"""Site folders and the chats on web tabs (D1742, D1816, SPEC BT-16).

A browser profile is a folder (`browser_profiles`, D1741 / BT-15); every web
SITE that profile has loaded is a REAL FOLDER in it, `<site key>/`, holding its
record, `.fused/site.json`: the site's last page, its visits, and the chats
started on it with the pages their tab went through (the chat's TRAIL). The
record's strings come from web pages and are data: cleaned and capped here
before they are saved, never markup. A folder without the record is a plain
folder of the person's own and is never touched. In this module a site's
`path` is its folder (`record_path` names the file); a `<site key>.fusedsite`
file is the layout before D1816, only read and migrated (`migrate_folder`).

A CHAT'S HOME (D1816) is the folder it works in, fixed when it starts: the
site folder for a chat started on a real site, the PROFILE folder for one
started on a blank, search or sign-in page. The chat side lives in one private
store beside the other per-session stores (`tasks_store.STATE_DIR/web.json`):
which profile a chat's tab is in, its home (`origin`), and the last page it was
on, so reopening the chat can open its tab there.

WHAT IS STORED, never what is navigated:
- A site record's `title` is the SITE's name: the title of a visit to its front
  page (path `/`, no query), else the site key. A deeper page never sets it.
  `title_root` says which: true = `title` came from the front page; false =
  it is the site key. A file written before the marker existed is repaired
  on read (so on its next write): its title is kept only when a front-page
  visit in `visits` carries that same title, else it becomes the site key.
- SIGN-IN PAGES ARE PASS-THROUGH (`is_signin`: a short list of hosts that
  exist only to sign in, `SIGNIN_HOSTS`). Such a page is no chat's home, never
  joins a chat's trail and never becomes its last page; its own site record is
  still written, and the browser history keeps it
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
import shutil
import tempfile
import threading
import time
import unicodedata
from urllib.parse import unquote_plus, urlsplit, urlunsplit

from fused_render import tasks_store
from fused_render.shell import storage

logger = logging.getLogger(__name__)

#: The site FILE of before D1816: read, migrated, never written.
EXT = ".fusedsite"
VERSION = 2
WEB_FILE = "web.json"
SEARCH_SITE = "google.com"

MAX_URL = 2048
MAX_TITLE = 300
MAX_VISITS = 200
MAX_TRAIL = 100
MAX_CHATS = 50
MAX_CHAT_SITES = 12
MAX_WEB_RECORDS = 5000
#: A site record bigger than this is not read (a listing never fails on it).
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

# Every site-record write in this process: a visit is a read-modify-write of
# one or two small files, and two tabs settling at once must not lose one.
_LOCK = threading.RLock()
# Bumped on every site-record write or removal here: the per-profile history
# index (`browser_profile_history`, D1743) is stamped with it, so it is never
# stale after a write that went through this module.
_WRITES = 0
#: A visit that is not typed counts once per this long (D1740's rule, kept
#: for the site records, D1743): a reload or a back/forward hop only moves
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


# ---- one site record ----------------------------------------------------------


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
    """Any parsed JSON (or garbage) as a well-formed site record for `site`,
    cleaned and capped. The `site` INSIDE a readable file wins over the name
    it was found under: a folder renamed by hand still belongs to its site."""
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
    return {"v": VERSION, "site": site,
            "title": title,
            "title_root": root,
            "first": _int(data.get("first")),
            "last": _int(data.get("last")),
            "last_url": clean_url(data.get("last_url")),
            "visits": _cap_visits(visits, now),
            "chats": chats}


def front_title(data: dict) -> tuple[str, bool]:
    """`(title, title_root)` of a site record from its visits alone: the
    newest front-page visit's title, else the site key (a file whose visits
    were forgotten or cleared, D1743)."""
    roots = [v for v in data.get("visits") or [] if v.get("title") and is_root_page(v.get("url"))]
    if roots:
        return max(roots, key=lambda v: v.get("last") or 0)["title"], True
    return data.get("site") or "", False


def record_path(path: str) -> str:
    """The record of the site at `path`: `.fused/site.json` in its folder; an
    old site file is its own record."""
    return path if path.endswith(EXT) else os.path.join(path, ".fused", "site.json")


def is_site(path: str) -> bool:
    """Is `path` a site folder: a real folder holding a site record?"""
    return (not path.endswith(EXT) and not os.path.islink(path)
            and os.path.isfile(record_path(path)))


def site_of(path: str) -> str:
    """The site key a site's path names (`reddit.com 2`, a site whose own name
    was taken, is reddit.com: a key has no space)."""
    name = os.path.basename(path.rstrip(os.sep))
    return (name[:-len(EXT)] if name.endswith(EXT) else name).split(" ")[0]


def _load(path: str):
    """The record's parsed JSON, None when it cannot be read."""
    record = record_path(path)
    try:
        if os.path.getsize(record) <= MAX_FILE_BYTES:
            with open(record, encoding="utf-8") as fh:
                return json.load(fh)
    except (OSError, ValueError):
        pass
    return None


def read_file(path: str) -> dict:
    """The record of the site at `path`, normalized. Missing, unreadable, too
    big or broken JSON reads as an empty record for the site its name says: a
    listing never fails on one, and the next visit rewrites it whole."""
    return normalize(_load(path), site_of(path))


def _dump(folder: str, data: dict) -> None:
    """`data` as `<folder>/site.json`, atomically (`folder` is there)."""
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".site.json.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(data, fh, ensure_ascii=False, indent=1)
        os.replace(tmp, os.path.join(folder, "site.json"))
    except OSError:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write_file(path: str, data: dict) -> bool:
    """Atomic write of one site's record, its folder made on the first one —
    whole, under a hidden name, then renamed, so a site folder never exists
    without its record. Never makes the PROFILE folder: one deleted in Finder
    must not come back because a tab was still open on it. False when not
    written."""
    profile = os.path.dirname(path)
    if path.endswith(EXT) or not os.path.isdir(profile):
        return False
    try:
        if os.path.isdir(path):
            own = os.path.join(path, ".fused")
            os.makedirs(own, exist_ok=True)
            _dump(own, data)
        else:
            fresh = tempfile.mkdtemp(dir=profile, prefix=".site-")
            try:
                own = os.path.join(fresh, ".fused")
                os.mkdir(own)
                _dump(own, data)
                os.chmod(fresh, 0o755)
                os.rename(fresh, path)
            except OSError:
                shutil.rmtree(fresh, ignore_errors=True)
                raise
        _wrote()
        return True
    except OSError:
        logger.warning("browser: could not write %s", path, exc_info=True)
        return False


def chat_count(path: str) -> int:
    """How many chats work in this folder (the transcripts in its bucket)."""
    from fused_render import claude_session_move as move
    from fused_render.agent_backends import roots

    found = 0
    for _b, root in roots.projects_roots(move.PROJECTS_DIR):
        try:
            found += sum(n.endswith(".jsonl") for n in os.listdir(os.path.join(root, move.munge(path))))
        except OSError:
            continue
    return found


def has_files(path: str) -> bool:
    """Is there anything in a site's folder besides the app's own record?"""
    try:
        return bool(set(os.listdir(path)) - {".fused", ".DS_Store"})
    except OSError:
        return False


def _is_home(path: str) -> bool:
    """Does `web.json` name this folder as any chat's home?"""
    return any(isinstance(r, dict) and path in (r.get("origin"), r.get("moving"))
               for r in web_state().values())


def remove_file(path: str) -> bool:
    """Take away a site whose history was cleared (D1743): its folder, only
    when it holds nothing but its record and no chat works in it or is on its
    way there. False when it stays (the caller keeps an empty record in it)."""
    try:
        own = os.path.join(path, ".fused")
        if (os.listdir(path) != [".fused"] or os.listdir(own) != ["site.json"]
                or chat_count(path) or _is_home(path)):
            return False
        # Piece by piece: a folder something was put in meanwhile stays.
        os.unlink(record_path(path))
        os.rmdir(own)
        os.rmdir(path)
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


# Per profile folder: site folder name -> (record's mtime_ns, inner site, used),
# so finding a renamed one does not re-read every record on every visit.
_INNER_SITES: dict[str, dict[str, tuple[int, str, bool]]] = {}


def _site_files(folder: str) -> list[tuple[str, str]]:
    """`(path, site)` for every site folder in profile `folder`, canonical
    names first. A copy ("google.com copy") of a site that has its canonical
    folder comes after it and is ignored by callers that take the first per
    site."""
    try:
        names = sorted(n for n in os.listdir(folder)
                       if not n.startswith(".") and is_site(os.path.join(folder, n)))
    except OSError:
        return []
    memo = _INNER_SITES.setdefault(folder, {})
    out = []
    for name in names:
        path = os.path.join(folder, name)
        try:
            mtime = os.stat(record_path(path)).st_mtime_ns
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
    out.sort(key=lambda ps: (os.path.basename(ps[0]) != ps[1], ps[0]))
    return out


def site_path(folder: str, key: str) -> str:
    """The folder of site `key` in profile `folder`: its canonical name when
    that is a site, else any site folder whose INSIDE says this site (renamed
    by hand), else the name to make it under — the canonical one, or `<key> 2`
    … when the person has a folder or file of their own there."""
    canonical = os.path.join(folder, key)
    if is_site(canonical):
        return canonical
    for path, site in _site_files(folder):
        if site == key:
            return path
    path, n = canonical, 1
    while os.path.lexists(path):
        n += 1
        path = f"{canonical} {n}"
    return path


def list_sites(folder: str) -> list[dict]:
    """One row per site in profile `folder` (`key`, `path`), canonical name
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
    """The sites the profile has USED: a record holding at least one visit or
    one chat (the empty `google.com` a profile starts with is not one yet)."""
    _site_files(folder)
    memo = _INNER_SITES.get(folder, {})
    return len({hit[1] for hit in memo.values() if hit[2]})


def ensure_file(folder: str, key: str, now: int | None = None) -> str | None:
    """The folder of site `key` in `folder`, made with an empty record when it
    is missing. None when the profile folder is not there."""
    with _LOCK:
        path = site_path(folder, key)
        if is_site(path):
            return path
        return path if write_file(path, empty_file(key, now)) else None


def chat_home(folder: str, url) -> str:
    """THE HOME OF A CHAT STARTED ON `url` in profile `folder` (D1816), and so
    a web tab's place: its site's folder once the site has one, else — a
    blank, search or sign-in page, or a site not visited yet — the profile."""
    key = site_key(url)
    if not key or is_search(url) or is_signin(url):
        return folder
    path = site_path(folder, key)
    return path if is_site(path) else folder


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
    (`{"id", "path"}`): its site's record gains the visit (the site folder made
    on the first one), and when the tab is attached to `chat` the page joins
    that chat's trail in its home site's record and becomes its last page in
    `web.json`. The chat's home never moves (D1816). A sign-in page
    (`is_signin`) gains its own site's visit only.

    Answers `{"site": {"key", "path"}, "home", "chat"?}` — `home` the tab's
    place on this page (`chat_home`), `chat` true when the page was kept for
    the chat — or None for a page with no site (blank, file:, data:, a failed
    parse) or a profile folder that is not there: nothing is saved for those."""
    key = site_key(url)
    clean = clean_url(url)
    folder = str(profile.get("path") or "")
    if not key or not clean or not os.path.isdir(folder):
        return None
    now = int(now if now is not None else time.time())
    page_title = clean_text(title, MAX_TITLE)
    with _LOCK:
        path = site_path(folder, key)
        data = read_file(path) if is_site(path) else empty_file(key, now)
        _add_visit(data, clean, page_title, bool(typed), bool(bump), now)
        if not write_file(path, data):
            return None
        out: dict = {"site": {"key": key, "path": path}, "home": chat_home(folder, url)}
        if chat and _chat_visit(str(chat), profile, key, clean, page_title, now):
            out["chat"] = True
    return out


def _chat_visit(sid: str, profile: dict, key: str, url: str, title: str, now: int) -> bool:
    rec = web_record(sid)
    # A sign-in page is pass-through: no trail step, no last page.
    if rec is None or rec.get("profile") != profile.get("id") or is_signin(url):
        return False
    home = str(rec.get("origin") or "")
    if home_site(rec) and not home.endswith(EXT) and (is_site(home) or not os.path.lexists(home)):
        data = read_file(home) if is_site(home) else empty_file(site_of(home), now)
        _add_step(data, sid, url, title, now)
        write_file(home, data)

    def mutate(store):
        cur = store.get(sid)
        if not isinstance(cur, dict):
            return None, False
        sites = [s for s in cur.get("sites") or [] if isinstance(s, str) and s != key]
        sites.append(key)
        cur.update({"last_url": url,
                    "title": title or (cur.get("title") if cur.get("last_url") == url else ""),
                    "sites": sites[-MAX_CHAT_SITES:], "updated": now})
        return cur, True

    try:
        tasks_store._update(WEB_FILE, mutate)
    except OSError:
        logger.warning("browser: could not save chat %s's page", sid, exc_info=True)
    return True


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


def attach(session_id: str, profile: dict, url, folder: str | None = None,
           now: float | None = None) -> dict | None:
    """Tie chat `session_id` to its web tab in `profile` and record its HOME:
    `folder`, the folder it was started in (the profile's or one of its
    sites'; anything else is not believed), else the one a chat on `url` starts
    in (`chat_home`). Fixed from then on (D1816). Answers `{"origin": {"path",
    "site"}}` (`site`: its key, None for the profile's own chat), None when
    the profile folder is not there."""
    sid = str(session_id or "")
    root = str(profile.get("path") or "")
    if not sid or not os.path.isdir(root):
        return None
    now = int(now if now is not None else time.time())
    # A sign-in page is no step of the chat (module docstring).
    clean = "" if is_signin(url) else clean_url(url)
    key = site_key(url) if clean else None

    with _LOCK:
        existing = web_record(sid)
        if existing and existing.get("origin"):
            return {"origin": _origin(existing)}
        home = os.path.abspath(folder) if folder else ""
        if home != root and not (os.path.dirname(home) == root and is_site(home)):
            home = chat_home(root, url)
        site = None
        if home != root:
            data = read_file(home)
            site = data["site"]
            data["chats"].setdefault(sid, {"started": now, "origin_url": clean,
                                           "last_url": clean, "trail": []})
            if clean:
                _add_step(data, sid, clean, "", now)
            write_file(home, data)
        record = {"profile": profile.get("id"), "origin": home, "site": site,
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
    return {"origin": _origin(saved)}


def home_site(rec: dict) -> str | None:
    """The site key of a chat's home, None for the profile's own chat."""
    home = str(rec.get("origin") or "")
    if home.endswith(EXT):  # a site file that could not be migrated
        return None if rec.get("provisional") else site_of(home)
    return rec.get("site") or None


def _origin(rec: dict) -> dict:
    return {"path": rec.get("origin"), "site": home_site(rec)}


def rewrite_paths(old_root: str, new_root: str) -> None:
    """A folder moved (a profile renamed in the app or in Finder, or the
    whole workspace): every chat home under it follows. Prefix remap with a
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
                for field in ("origin", "moving"):
                    moved = remap(rec.get(field))
                    if moved != rec.get(field):
                        rec[field] = moved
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


# ---- from site files to site folders (D1816) ------------------------------------
#
# Before D1816 a site was one `<site key>.fusedsite` file and every web chat
# worked in the profile folder. `migrate_folder` turns the files into folders
# and gives each chat of a real site its new home, `moving` naming the folder
# its transcript is still in; `move_chats` then carries the transcripts, each
# once its chat is not running. Until then the chat is listed under its site
# and still opened where its transcript is (routers/tasks `_place`). Every step
# may be cut short and run again: the old file goes last.


def _merge(new: dict, old: dict) -> dict:
    """Two records of one site as one: the newer one's facts, every page and
    chat of both. Counts take the larger, never the sum (a pass cut short
    runs again over what it already wrote)."""
    if old["last"] > new["last"]:
        new, old = old, new
    pages = {v["url"]: dict(v) for v in old["visits"]}
    for v in new["visits"]:
        was = pages.get(v["url"])
        pages[v["url"]] = v if was is None else {
            "url": v["url"], "title": v["title"] or was["title"],
            "count": max(v["count"], was["count"]), "typed": max(v["typed"], was["typed"]),
            "last": max(v["last"], was["last"])}
    chats = {**old["chats"], **new["chats"]}
    for sid in old["chats"].keys() & new["chats"].keys():
        a, b = old["chats"][sid], new["chats"][sid]
        steps = {(x["t"], x["url"]): x for x in a["trail"] + b["trail"]}
        last = max((a, b), key=_chat_at)
        chats[sid] = {**last, "started": min(x["started"] for x in (a, b)),
                      "origin_url": a["origin_url"] or b["origin_url"],
                      "trail": [steps[k] for k in sorted(steps, key=lambda k: k[0])]}
    out = {**new, "visits": list(pages.values()), "chats": chats,
           "first": min((x["first"] for x in (new, old) if x["first"]), default=0),
           "last_url": new["last_url"] or old["last_url"]}
    if not new["title_root"] and old["title_root"]:
        out.update(title=old["title"], title_root=True)
    return normalize(out, new["site"])


def old_files(folder: str) -> list[str]:
    """The site files of before D1816 still in profile `folder`."""
    try:
        return [os.path.join(folder, n) for n in sorted(os.listdir(folder))
                if n.endswith(EXT) and not n.startswith(".")
                and os.path.isfile(os.path.join(folder, n))]
    except OSError:
        return []


def migrate_folder(profile_id: str, folder: str, carry=None) -> bool:
    """Every old site file of profile `folder` as a site folder. `carry(old,
    new)`: the app's other stores that name the file follow it; False keeps
    the file for the next pass. A file that does not read is left as it is (it
    still opens as a site file) and tried again. True when none is left."""
    files = old_files(folder)
    done = True
    with _LOCK:
        moved: dict[str, str] = {}
        for file in files:
            raw = _load(file)
            if not isinstance(raw, dict):
                done = False
                continue
            data = normalize(raw, site_of(file))
            path = site_path(folder, data["site"])
            if write_file(path, _merge(read_file(path), data) if is_site(path) else data):
                moved[file] = path
            else:
                done = False
        # …and a chat whose file went before: to another app's migration, or deleted.
        if moved or any(isinstance(r, dict) and str(r.get("origin") or "").endswith(EXT)
                        for r in web_state().values()):
            _rehome(profile_id, folder, moved)
        for file, path in moved.items():
            if carry is not None and carry(file, path) is False:
                done = False
                continue
            try:
                os.unlink(file)
            except FileNotFoundError:
                pass
            except OSError:
                logger.warning("browser: could not remove %s", file, exc_info=True)
                done = False
    return done


def _rehome(profile_id: str, folder: str, moved: dict[str, str]) -> None:
    """The chats of the migrated files in `web.json`: a real site's chat now
    lives in its site folder (`moving`: where its transcript still is), one
    that never left its search or sign-in page is the profile's. A chat with
    no record of its own that was opened on a site file (New task there) gets
    one."""
    strays = {sid: file for sid, file in (_chats_on_files(folder) if moved else {}).items()
              if file in moved}

    def mutate(store):
        changed = False
        for rec in store.values():
            if not isinstance(rec, dict):
                continue
            file = rec.get("origin")
            if not isinstance(file, str) or not file.endswith(EXT) or os.path.dirname(file) != folder:
                continue
            path = moved.get(file)
            if path is None and os.path.isfile(file):
                continue  # did not read: left as it was
            if path is None:
                # Already a folder (another install on this workspace, a
                # `web.json` from a backup): that is the chat's site.
                there = site_path(folder, site_of(file))
                path = there if is_site(there) else None
            if path is None or rec.get("provisional"):
                rec.update(origin=folder, site=None)
            else:
                rec.update(origin=path, site=read_file(path)["site"], moving=folder)
            rec.pop("provisional", None)
            changed = True
        for sid, file in strays.items():
            if isinstance(store.get(sid), dict):
                continue
            data = read_file(moved[file])
            store[sid] = {"profile": profile_id, "origin": moved[file], "site": data["site"],
                          "last_url": data["last_url"], "title": "", "sites": [data["site"]],
                          "updated": int(time.time()), "moving": folder}
            changed = True
        return None, changed

    tasks_store._update(WEB_FILE, mutate)


def _chats_on_files(folder: str) -> dict[str, str]:
    """session id -> the old site file it was opened on, for the chats whose
    transcripts are in profile `folder`'s bucket."""
    from fused_render import claude_session_move as move
    from fused_render.agent_backends import roots

    out = {}
    for _b, root in roots.projects_roots(move.PROJECTS_DIR):
        bucket = os.path.join(root, move.munge(folder))
        try:
            names = os.listdir(bucket)
        except OSError:
            continue
        for name in names:
            if not name.endswith(".jsonl"):
                continue
            cwd, _t, _p, pane, _e = tasks_store.head(os.path.join(bucket, name))
            if cwd == folder and pane and pane.endswith(EXT):
                out[name[:-len(".jsonl")]] = pane
    return out


def _note_moves(folder: str, waiting: dict[str, str]) -> bool:
    """The map someone needs to put transcripts back by hand, written BEFORE
    any of them moves: `<profile>/.fused/migration-<date>.json`, each session's
    old and new transcript. False when it could not be: nothing moves then."""
    from fused_render import claude_session_move as move

    path = os.path.join(folder, ".fused", time.strftime("migration-%Y-%m-%d.json"))
    try:
        with open(path, encoding="utf-8") as fh:
            data = json.load(fh)
        chats = data["chats"]
    except FileNotFoundError:
        data = {"v": 1, "profile": folder, "chats": {}}
        chats = data["chats"]
    except (OSError, ValueError, KeyError, TypeError):
        logger.warning("browser: %s does not read; no chat is moved", path)
        return False
    new = {sid: [{"from": a, "to": b} for a, b in move.session_paths(sid, folder, home)]
           for sid, home in waiting.items() if sid not in chats}
    new = {sid: moves for sid, moves in new.items() if moves}
    if not new:
        return True
    chats.update(new)
    try:
        storage.write_json(path, data)
    except OSError:
        logger.warning("browser: could not write %s; no chat is moved", path, exc_info=True)
        return False
    return True


#: How long one pass carries transcripts (it runs inside a Tasks listing); the
#: rest go on the next, listed under their sites meanwhile.
MOVE_BUDGET_S = 3.0


def move_chats(folder: str) -> list[str]:
    """Carry the transcripts of profile `folder`'s chats that have a site for
    a home into it (`claude_session_move.move_session`). One that is running,
    or could not be moved whole, waits for the next pass; one with no
    transcript anywhere has nothing to carry. Answers the ones settled now."""
    waiting = {sid: rec["origin"] for sid, rec in web_state().items()
               if isinstance(rec, dict) and rec.get("moving") == folder and is_site(rec["origin"])}
    if not waiting or not _note_moves(folder, waiting):
        return []
    from fused_render import claude_session_move as move

    settled, until = [], time.monotonic() + MOVE_BUDGET_S
    for sid, home in waiting.items():
        if move.move_session(sid, folder, home) != move.WAITING:
            settled.append(sid)
        if time.monotonic() > until:
            break

    def mutate(store):
        for sid in settled:
            if isinstance(store.get(sid), dict):
                store[sid].pop("moving", None)
        return None, True

    if settled:
        tasks_store._update(WEB_FILE, mutate)
    return settled
