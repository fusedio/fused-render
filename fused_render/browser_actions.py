"""QUICK ACTIONS for the browser tab on screen (SPEC §58 BT-21, D1748).

Inferred locally, with no model call: a probe in the page yields only its
KIND's signals (counts and booleans, never its text), the person's recent
actions on that tab come from `browser_views` (what they clicked, an Enter in
a field, the moves they made; never what they typed), and the Browser
expert's notes for the site may add what worked before. Up to MAX_ACTIONS,
best first; none when nothing fits (a sign-in page offers none). A tap sends
the action's prompt to the chat, which then uses the browser tools.
"""
from __future__ import annotations

import re

MAX_ACTIONS = 4

#: The page's signals, computed in the page; only these leave it.
PROBE_JS = r"""(() => {
  const q = s => document.querySelector(s), all = s => Array.from(document.querySelectorAll(s));
  const vis = e => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
  const og = ((q('meta[property="og:type"]') || {}).content || '').toLowerCase();
  const ld = [];
  all('script[type="application/ld+json"]').slice(0, 10).forEach(s => {
    try { const j = JSON.parse(s.textContent); [].concat(j['@graph'] || j).forEach(o => { if (o && o['@type']) ld.push(...[].concat(o['@type']).map(String)); }); } catch (e) {}
  });
  const text = (document.body ? document.body.innerText : '').slice(0, 30000);
  const fields = all('input, textarea, select').filter(e => vis(e) &&
    !['hidden', 'submit', 'button', 'search', 'checkbox', 'radio', 'image', 'reset'].includes((e.type || '').toLowerCase()) &&
    !(e.name && /^(q|query|search|k|keywords?)$/i.test(e.name)));
  return {
    og, ld: ld.slice(0, 20),
    article: !!q('article'), video: all('video').some(vis),
    fields: fields.length, password: all('input[type=password]').some(vis),
    search: !!q('input[type=search], input[name=q], input[name=query], input[name=search_query], [role=search] input'),
    query: /[?&](q|query|search|search_query|k|keywords?)=/i.test(location.search),
    prices: Math.min((text.match(/[$€£₹¥]\s?\d[\d,.]*/g) || []).length, 999),
    results: Math.min(all('h3 a, a h3, [data-component-type="s-search-result"], li.result, .result a').filter(vis).length, 999),
    cart: /add to (cart|bag|basket)|buy now|checkout/i.test(text),
    travel: /\b(flights?|hotels?|check-?in|check-?out|depart(ure|ing)?|return date|nights?|round.?trip|one.?way)\b/i.test(text),
    words: Math.min(text.split(/\s+/).length, 99999)
  };
})()"""

#: Each page kind's actions: (label, icon, prompt).
_KIND_ACTIONS = {
    "article": [
        ("Summarise this page", "summary",
         "Read the page in my browser tab and summarise it in a few short points."),
        ("Key points", "points",
         "Read the page in my browser tab and list its key points, one line each."),
    ],
    "product": [
        ("Compare prices", "price",
         "This browser tab shows a product. Find the same product on two or three other shops "
         "and compare the price and delivery, in a short table."),
        ("Find reviews", "reviews",
         "This browser tab shows a product. Find what reviewers and buyers say about it and "
         "give me the main pros and cons."),
    ],
    "results": [
        ("Open and compare the top 3", "compare",
         "Open the top three results in my browser tab one after another and compare them "
         "for me in a short table."),
    ],
    "travel": [
        ("Find the cheapest", "cheapest",
         "In my browser tab, find the cheapest option among these results and tell me what "
         "it includes (times, stops, bags, fees)."),
    ],
    "form": [
        ("Help me fill this", "form",
         "Help me fill in the form in my browser tab: read it, ask me for anything you need, "
         "fill what you can, and point at password, payment and the final submit for me."),
    ],
    "video": [
        ("Summarise this video", "video",
         "Summarise the video in my browser tab from its page (title, description, chapters "
         "or transcript if the page shows them)."),
    ],
}

_CART_RE = re.compile(r"add to (cart|bag|basket)|added to (cart|bag|basket)", re.I)
_ARTICLE_LD = {"article", "newsarticle", "blogposting", "report", "scholarlyarticle", "techarticle"}


def classify(sig: dict) -> str:
    """The page's kind from its signals: signin, video, product, travel,
    results, article, form, or "" (none fits). Pure."""
    if not isinstance(sig, dict):
        return ""
    ld = {str(t).lower() for t in sig.get("ld") or []}
    og = str(sig.get("og") or "")
    fields, prices, words = int(sig.get("fields") or 0), int(sig.get("prices") or 0), int(sig.get("words") or 0)
    if sig.get("password") and fields <= 4:
        return "signin"
    if "videoobject" in ld or og.startswith("video") or (sig.get("video") and words < 3000):
        return "video"
    if "product" in ld or og == "product" or (sig.get("cart") and 1 <= prices < 25 and not sig.get("query")):
        return "product"
    if sig.get("travel") and prices >= 5:
        return "travel"
    if int(sig.get("results") or 0) >= 5 or (sig.get("query") and prices >= 8):
        return "results"
    if ld & _ARTICLE_LD or og == "article" or (sig.get("article") and words > 300) or words > 800:
        return "article"
    if fields >= 3:
        return "form"
    return ""


def from_person(recent: list) -> list:
    """Actions from what the person just did on the tab (newest last). Pure."""
    out = []
    items = [i for i in recent or [] if isinstance(i, dict)]
    if any(i.get("how") == "key:Enter" and i.get("role") == "field" for i in items[-4:]):
        out.append(("Refine this search", "search",
                    "I just searched in my browser tab. Look at the results and help me narrow "
                    "them down: suggest better filters or terms and apply the best one."))
    if any(i.get("how") == "click" and _CART_RE.search(i.get("text") or "") for i in items[-6:]):
        out.append(("Check total and delivery", "cart",
                    "I just added something to the cart in my browser tab. Check the cart's total, "
                    "delivery cost and date for me, without placing the order."))
    if sum(1 for i in items if i.get("how") == "nav") >= 3:
        out.append(("Compare what I opened", "compare",
                    "I opened several pages in my browser tab just now. Go back through them with "
                    "browser_back and compare what they offer, in a short table."))
    return out


def from_expert(notes: str, site: str) -> list:
    """The best line of the Browser expert's notes for ``site`` (the highest
    count) as one action. Pure."""
    best, best_n = "", 0
    for line in (notes or "").splitlines():
        m = re.match(r"^\s*-\s*\[(\d+)[^\]]*\]\s*[^\s:]+:\s*(.+)$", line)
        if m and int(m.group(1)) > best_n:
            best, best_n = m.group(2).strip(), int(m.group(1))
    if not best:
        return []
    return [("Use what worked before", "expert",
             "On %s, do what worked on earlier visits (from the Browser expert's notes: %s)."
             % (site, best[:200]))]


def rank(kind: str, person: list, expert: list) -> list:
    """`[{label, icon, prompt}]`: the person's actions first, then the page
    kind's, then the expert's; at most MAX_ACTIONS, no repeats; none on a
    sign-in page. Pure."""
    if kind == "signin":
        return []
    out, seen = [], set()
    for label, icon, prompt in list(person) + _KIND_ACTIONS.get(kind, []) + list(expert):
        if label in seen:
            continue
        seen.add(label)
        out.append({"label": label, "icon": icon, "prompt": prompt})
    return out[:MAX_ACTIONS]


def for_tab_on_screen(parts: bool = False) -> dict:
    """`{kind, actions}` for the browser tab on screen; no actions with no
    page. With `parts`, also its `site`, `title`, and the person's and the
    expert's actions apart (`person`, `expert`) for the suggestion pills
    (`browser_pills`, D1780). Server thread."""
    from fused_render import browser_drive as drive
    from fused_render import browser_policy as bp
    from fused_render import browser_engine
    from fused_render.shell import browser_sites

    if drive.available():
        return {"kind": "", "actions": []}
    main = drive._engine_main()
    found = main(browser_engine.on_screen_tab)
    if found is None:
        return {"kind": "", "actions": []}
    owner, vid = found
    tab = drive._Tab(owner, vid, main)
    state = tab.state() or {}
    url = state.get("url") or ""
    if not bp.is_web_url(url):
        return {"kind": "", "actions": []}
    try:
        sig = tab.eval(PROBE_JS) or {}
    except (RuntimeError, TimeoutError):
        sig = {}
    kind = classify(sig)
    recent = main(lambda: owner.recent_actions(vid)) or []
    site = browser_sites.site_key(url) or ""
    expert = from_expert(drive._expert_notes(site), site) if site and kind != "signin" else []
    person = from_person(recent)
    out = {"kind": kind, "actions": rank(kind, person, expert)}
    if parts:
        def pills(rows, source):
            return [{"label": a, "icon": b, "prompt": c, "source": source} for a, b, c in rows]
        out.update(site=site, title=str(state.get("title") or ""),
                   person=pills(person, "person"), expert=pills(expert, "expert"))
    return out
