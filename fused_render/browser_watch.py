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
(parameter names are kept), cookies, the chat's tools' own actions. A page
on a sign-in host is one step, "signed in on <host>".
"""
from __future__ import annotations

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


def is_signin(url) -> bool:
    from fused_render.shell import browser_sites

    return browser_sites.is_signin(url)


def meaningful(steps: list) -> int:
    """How many of the person's own clicks and field entries the visit holds
    (page opens and sign-ins are not counted). Pure."""
    return sum(1 for s in steps
               if s.get("how") in ("click", "type") or str(s.get("how") or "").startswith("key:"))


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


def admit(waiting: list, site: str, today: str) -> tuple[bool, list]:
    """``(file it?, names to drop first)`` for a new note on ``site``, given
    the "Watched:" notes waiting (`[(name, title)]`, oldest first; a name
    starts with its YYYYMMDD): no more than PER_SITE_DAY for one site in one
    day; at most MAX_WAITING waiting, the oldest going to make room. Pure."""
    prefix = "%s %s — " % (WATCHED, site)
    same_day = sum(1 for name, title in waiting if name.startswith(today) and title.startswith(prefix))
    if same_day >= PER_SITE_DAY:
        return False, []
    over = len(waiting) + 1 - MAX_WAITING
    return True, [name for name, _ in waiting[:max(0, over)]]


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
    ok, drop = admit(_watched_notes(inbox), site, time.strftime("%Y%m%d"))
    if not ok:
        return {"skipped": "enough from this site today"}
    for name in drop:
        try:
            os.remove(os.path.join(inbox, name))
        except OSError:
            pass
    title, body = format_note(site, steps, first_title)
    notes.add(spec, "watch", title, body)
    return {"saved": len(steps)}
