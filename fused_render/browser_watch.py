"""WATCH ME (SPEC §58 BT-20, D1747): the Browser expert learns from the
person's own browsing.

The person switches watching on for one browser tab (its bar's toggle; the
chat can never switch it on). While it is on, `browser_views` records their
own actions on that tab as steps, each with the page it happened on, in the
app's memory only. When it stops (the toggle, the tab closing, or the caps
below) the steps become ONE note in the Browser expert's inbox, which its
learning run folds into per-site knowledge; the recording is dropped.

Never recorded: what is typed (a field by its label only; a password, card
or one-time-code field only as "a private field"), page text, query values
(parameter names are kept), anything from another tab. A page on a sign-in
host (`browser_sites.SIGNIN_HOSTS`) is one step, "signed in on <host>".
"""
from __future__ import annotations

from urllib.parse import parse_qsl, urlsplit

MAX_STEPS = 300
MAX_SECONDS = 30 * 60
MAX_DESCRIPTION = 200
TITLE_MAX = 80


def scrub_url(url) -> str:
    """``site/path?name=&name=``: the host without `www.`, the path, the
    query's parameter names without their values; "" when not a web
    address. Pure."""
    try:
        parts = urlsplit(str(url or ""))
    except ValueError:
        return ""
    if parts.scheme not in ("http", "https") or not parts.hostname:
        return ""
    host = parts.hostname.lower()
    host = host[4:] if host.startswith("www.") else host
    if parts.port and parts.port not in (80, 443):
        host = "%s:%d" % (host, parts.port)
    names = []
    for name, _value in parse_qsl(parts.query, keep_blank_values=True):
        if name not in names:
            names.append(name)
    query = ("?" + "&".join("%s=" % n for n in names)) if names else ""
    return host + (parts.path or "/") + query


def is_signin(url) -> bool:
    from fused_render.shell import browser_sites

    return browser_sites.is_signin(url)


def step_line(step: dict) -> str:
    """One recorded step as the note reads it. Pure."""
    from fused_render.browser_drive import _person_item

    if step.get("how") == "signin":
        return "signed in on %s" % step.get("host", "a sign-in page")
    if step.get("how") == "nav":
        page = step.get("page") or {}
        title = (page.get("title") or "")[:TITLE_MAX]
        return 'opened %s%s' % (page.get("url") or "a page", ', "%s"' % title if title else "")
    return _person_item(step, "", "")


def format_note(steps: list, description: str = "") -> tuple[str, str]:
    """`(title, body)` of the note for ``steps``: numbered, grouped by page,
    each with its time from the start. Pure."""
    sites = []
    for s in steps:
        site = ((s.get("page") or {}).get("url") or "").split("/", 1)[0]
        if site and site not in sites:
            sites.append(site)
    what = (description or "").strip()[:MAX_DESCRIPTION] or "no description"
    title = "Watched: %s — %s" % (", ".join(sites[:4]) or "a site", what)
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
    intro = ("The person's own way of doing a task, recorded while they browsed with "
             "\"Watch me\" on. What they were doing: %s." % what)
    return title, intro + "\n" + "\n".join(lines).strip()


def save(steps: list, description: str = "") -> dict:
    """File the note into the Browser expert's inbox: `{saved, expert}`, or
    `{error}` (no steps, no Browser expert). The steps are not kept."""
    if not steps:
        return {"error": "Nothing was recorded."}
    try:
        from fused_render.browser_drive import BROWSER_EXPERT
        from fused_render.experts import notes, store

        spec = store.find(BROWSER_EXPERT)
        if spec is None:
            return {"error": "The Browser expert is not there (it comes with Browser tabs)."}
        title, body = format_note(steps, description)
        notes.add(spec, "watch", title, body)
        return {"saved": len(steps), "expert": spec.id}
    except Exception as exc:  # noqa: BLE001 — the person is told it was not saved
        return {"error": "The steps could not be saved (%s)." % exc}
