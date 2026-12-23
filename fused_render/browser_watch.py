"""LEARN FROM MY BROWSING (SPEC §58 BT-20, D1747): the Browser expert learns
from the person's own browsing, passively.

While the "Learn from my browsing" preference is on (with Browser tabs on),
every browser tab records the person's own actions as steps of a SITE VISIT,
in the app's memory only (`browser_views`). A visit ends when the tab leaves
the site, closes, has been idle VISIT_IDLE_S, or reached VISIT_MAX_STEPS; then
`save_visit` files it as ONE note in the Browser expert's inbox — unless it
holds fewer than MIN_MEANINGFUL of the person's own clicks or field entries
(noise), or the caps say no: PER_SITE_DAY notes per site per day, MAX_WAITING
"Watched:" notes waiting (the oldest waiting ones go). The expert's learning
run looks for repeated patterns across them.

Never recorded: what is typed (a field by its label only; a password, card
or one-time-code field only as "a private field"), page text, query values
(parameter names are kept; a page title that repeats one has it cut out),
cookies, the chat's tools' own actions. A page
on a sign-in host is one step, "signed in on <host>".
"""
from __future__ import annotations

import json
import os
import time
from urllib.parse import parse_qsl, urlsplit

VISIT_MAX_STEPS = 60
VISIT_IDLE_S = 5 * 60
MIN_MEANINGFUL = 3
PER_SITE_DAY = 6
MAX_WAITING = 40
TITLE_MAX = 80
WATCHED = "Watched:"


def site_of(url) -> str:
    """The visit's site: the host without `www.` (and a port that is not the
    scheme's own); "" when not a web address. Pure."""
    try:
        parts = urlsplit(str(url or ""))
        port = parts.port
    except ValueError:
        return ""
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return ""
    host = parts.hostname.lower()
    host = host[4:] if host.startswith("www.") else host
    return "%s:%d" % (host, port) if port and port not in (80, 443) else host


def scrub_url(url) -> str:
    """``site/path?name=&name=``: the site, the path, the query's parameter
    names without their values; "" when not a web address. Pure."""
    site = site_of(url)
    if not site:
        return ""
    parts = urlsplit(str(url))
    names = []
    for name, _value in parse_qsl(parts.query, keep_blank_values=True):
        if name not in names:
            names.append(name)
    query = ("?" + "&".join("%s=" % n for n in names)) if names else ""
    return site + (parts.path or "/") + query


#: How much of a title and how many parameter values `page_title` looks at.
_TITLE_SCAN = 2000
_VALUES_MAX = 50


def _folded(text: str) -> tuple[str, list]:
    """``text`` lower-cased with each run of spaces and "+" as one space, and
    for each of its characters the index it came from. Pure."""
    out, where, gap = [], [], False
    for i, ch in enumerate(text):
        if ch.isspace() or ch == "+":
            if not gap and out:
                out.append(" ")
                where.append(i)
            gap = True
            continue
        gap = False
        out.append(ch.lower())
        where.append(i)
    return "".join(out), where


def page_title(url, title) -> str:
    """``title`` as a step may keep it (at most TITLE_MAX characters): every
    value of the address's query or fragment parameters it repeats (a search
    results title names what was searched for) is cut out as "…", ignoring
    case and spacing. Every match is found in the original title first and
    overlapping ones are merged; a value of one or two characters counts only
    as a whole word. Plain substring search: no pattern built from the page.
    Pure."""
    text = str(title or "")[:_TITLE_SCAN]
    try:
        parts = urlsplit(str(url or ""))
        values = parse_qsl(parts.query) + parse_qsl(parts.fragment)
    except ValueError:
        values = []
    folded, where = _folded(text)
    spans = []
    for _name, value in values[:_VALUES_MAX]:
        needle = _folded(value[:_TITLE_SCAN])[0].strip()
        if not needle:
            continue
        short = len(needle) <= 2
        at = folded.find(needle)
        while at >= 0:
            end = at + len(needle)
            if not short or ((at == 0 or not folded[at - 1].isalnum())
                             and (end == len(folded) or not folded[end].isalnum())):
                spans.append((where[at], where[end - 1] + 1))
            at = folded.find(needle, at + 1)
    out, pos = [], 0
    for a, b in sorted(spans):
        if out and a <= pos:
            pos = max(pos, b)  # overlaps the span before: one cut
            continue
        out.append(text[pos:a] + "…")
        pos = b
    return ("".join(out) + text[pos:])[:TITLE_MAX]


def is_signin(url) -> bool:
    from fused_render.shell import browser_sites

    return browser_sites.is_signin(url)


def meaningful(steps: list) -> int:
    """How many of the person's own clicks and field entries (typing in a
    field, an Enter that submits it) the visit holds; page opens, sign-ins
    and keys that only move or dismiss (Tab, Escape) are not counted. Pure."""
    return sum(1 for s in steps if s.get("how") in ("click", "type", "key:Enter"))


def step_line(step: dict) -> str:
    """One recorded step as the note reads it. Pure."""
    from fused_render.browser_drive import _person_item

    if step.get("how") == "signin":
        return "signed in on %s" % step.get("host", "a sign-in page")
    if step.get("how") == "nav":
        page = step.get("page") or {}
        title = (page.get("title") or "")[:TITLE_MAX]
        return "opened %s%s" % (page.get("url") or "a page", ', "%s"' % title if title else "")
    return _person_item(step, "", "")


def note_title(site: str, first_title: str) -> str:
    title = (first_title or "").strip()
    cut = (title[:60] + ("…" if len(title) > 60 else "")) if title else "no title"
    return "%s %s — %s" % (WATCHED, site, cut)


def format_note(site: str, steps: list, first_title: str = "") -> tuple[str, str]:
    """`(title, body)` of a visit's note: numbered steps grouped by page,
    each with its time from the visit's start. Pure."""
    lines, page_key, n = [], None, 0
    for s in steps:
        page = s.get("page") or {}
        key = page.get("url") or ""
        if key != page_key:
            page_key = key
            head = key or "a page"
            if page.get("title"):
                head += ' — "%s"' % page["title"][:TITLE_MAX]
            if lines:
                lines.append("")
            lines.append("On %s:" % head)
        n += 1
        lines.append("%d. (+%ds) %s" % (n, int(s.get("t") or 0), step_line(s)))
    intro = ("A passive observation of the person's own browsing on %s (\"Learn from my "
             "browsing\"): what they clicked, which fields they filled and where they went." % site)
    return note_title(site, first_title), intro + "\n" + "\n".join(lines).strip()


def _watched_notes(inbox: str) -> list:
    """`[(name, title)]` of the "Watched:" notes waiting, oldest first."""
    out = []
    try:
        names = sorted(n for n in os.listdir(inbox) if n.endswith(".md"))
    except OSError:
        return out
    for name in names:
        try:
            with open(os.path.join(inbox, name), encoding="utf-8") as fh:
                first = fh.readline()
        except OSError:
            continue
        title = first.removeprefix("# ").strip()
        if title.startswith(WATCHED):
            out.append((name, title))
    return out


def admit(waiting: list, site: str, today: str, filed_today: int = 0) -> tuple[bool, list]:
    """``(file it?, names to drop after)`` for a new note on ``site``, given
    the "Watched:" notes waiting (`[(name, title)]`, oldest first; a name
    starts with its YYYYMMDD) and how many notes were filed for ``site``
    today (`filed_today`, counted whether or not they still wait): no more
    than PER_SITE_DAY for one site in one day; at most MAX_WAITING waiting,
    the oldest going to make room. Pure."""
    if max(waiting_today(waiting, site, today), filed_today) >= PER_SITE_DAY:
        return False, []
    over = len(waiting) + 1 - MAX_WAITING
    return True, [name for name, _ in waiting[:max(0, over)]]


def waiting_today(waiting: list, site: str, today: str) -> int:
    """How many of the "Watched:" notes waiting were filed for ``site``
    today. Pure."""
    prefix = "%s %s — " % (WATCHED, site)
    return sum(1 for name, title in waiting if name.startswith(today) and title.startswith(prefix))


def filed_count(ledger, site: str, today: str) -> int:
    """How many notes the day's ledger (`{"day", "sites": {site: n}}`) says
    were filed for ``site`` today; 0 for another day or no ledger. Pure."""
    if not isinstance(ledger, dict) or ledger.get("day") != today or not isinstance(ledger.get("sites"), dict):
        return 0
    n = ledger["sites"].get(site)
    return n if isinstance(n, int) and n > 0 else 0


def _ledger_path(spec) -> str:
    from fused_render.experts import paths

    return os.path.join(spec.home, paths.APP_DIR, "watched-today.json")


def _read_ledger(path: str):
    try:
        with open(path, encoding="utf-8") as fh:
            return json.load(fh)
    except (OSError, ValueError):
        return None


def _write_ledger(path: str, ledger: dict) -> None:
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(ledger, fh)
    os.replace(tmp, path)


def save_visit(site: str, steps: list, first_title: str = "") -> dict:
    """File one visit for the Browser expert: `{saved}`, or `{skipped: why}`.
    The steps are not kept either way."""
    if meaningful(steps) < MIN_MEANINGFUL:
        return {"skipped": "noise"}
    from fused_render.browser_drive import BROWSER_EXPERT
    from fused_render.experts import notes, store

    spec = store.find(BROWSER_EXPERT)
    if spec is None:
        return {"skipped": "no Browser expert"}
    inbox = os.path.join(spec.home, "inbox")
    today = time.strftime("%Y%m%d")
    ledger_path = _ledger_path(spec)
    ledger = _read_ledger(ledger_path)
    waiting = _watched_notes(inbox)
    filed = filed_count(ledger, site, today)
    ok, drop = admit(waiting, site, today, filed)
    if not ok:
        return {"skipped": "enough from this site today"}
    # The day's count is written BEFORE the note (from the larger of the
    # ledger and the notes still waiting): a note the ledger does not count
    # is never filed.
    same_day = isinstance(ledger, dict) and ledger.get("day") == today and isinstance(ledger.get("sites"), dict)
    sites = dict(ledger["sites"]) if same_day else {}
    sites[site] = max(filed, waiting_today(waiting, site, today)) + 1
    try:
        _write_ledger(ledger_path, {"day": today, "sites": sites})
    except OSError:
        return {"skipped": "the day's count could not be written"}
    title, body = format_note(site, steps, first_title)
    notes.add(spec, "watch", title, body)
    # The oldest waiting notes go only once the new one is written.
    for name in drop:
        try:
            os.remove(os.path.join(inbox, name))
        except OSError:
            pass
    return {"saved": len(steps)}
