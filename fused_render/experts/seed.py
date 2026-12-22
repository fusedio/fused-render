"""The shipped experts (`shipped/<key>/`: `expert.json`, `subject.md` and `skills/*.md`).

Each is installed once, while its switch is on: Canvases for most (their subjects are canvases and the bucket
the S3 tools read, which the Canvases switch gates), Browser tabs for one whose manifest says `"gate":
"browser_tabs"` (the Browser expert, D1746, whose subject is the browser tools). `<root>/.state/seeded.json` lists the keys installed, so one the
user deletes stays deleted and one shipped later is still installed; one whose name the user already gave an
expert of their own is marked done and not installed. Its skills are the files in `skills/` (`# Title`, then a
`trigger:` line) turned into Claude Code skills whose description is the title and the trigger words. `"folder":
"canvases"` gives it the canvas copies folder, so a task in a canvas copy gets its guidance by itself.

**Updates.** A newer build's text for an installed shipped expert reaches it piece by piece (its `about`, its
subject, each skill), but only a piece still exactly as last shipped: one the user or a learning run changed is
theirs and stays. `<root>/.state/shipped.json` records, per key, the installed expert's id and a hash of each
piece as last shipped. An expert installed before that record existed is matched to its key by name, and the
app's own commits in its home stand in for the record: the first ("Created", the text it was installed with) and
the specialists-to-experts rename (`migrate.py`, which rewrote words in the subject) — a piece equal to either is
untouched. They are trusted only once proved to be the shipped expert (one piece the install wrote is the shipped
text today), never the user's own of the same name. A deleted expert is never recreated, and one with a session
open or a learning run in flight is left for the next pass. Only the files it rewrites are committed.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import subprocess
import sys
import threading

from fused_render.experts import history, paths, store
from fused_render.experts import home as hm

logger = logging.getLogger(__name__)

SHIPPED = os.path.join(os.path.dirname(os.path.abspath(__file__)), "shipped")

#: One pass at a time: the server's startup and the Canvases switch (shell/prefs.py) each run one on a thread of
#: their own, and two at once would both find a key not yet in `seeded.json` and install it twice.
_SEED_LOCK = threading.Lock()


def _skill(text: str, stem: str) -> str:
    title, _, rest = text.partition("\n")
    trigger, _, body = rest.partition("\n")
    title = title.removeprefix("# ").strip()
    words = trigger.removeprefix("trigger:").strip()
    return hm.skill_text(stem, f"{title}. Use when the work involves: {words}", f"# {title}\n\n{body.strip()}")


def _shipped(key: str) -> tuple[dict, str, dict[str, str]]:
    """`(manifest, subject, {skill: SKILL.md text})` as this build ships `key`."""
    man = hm.read_json(os.path.join(SHIPPED, key, "expert.json"), {})
    skills_dir = os.path.join(SHIPPED, key, "skills")
    skills = {n[:-3]: _skill(hm.read_text(os.path.join(skills_dir, n)), n[:-3])
              for n in sorted(os.listdir(skills_dir)) if n.endswith(".md")}
    return man, hm.read_text(os.path.join(SHIPPED, key, "subject.md")), skills


def _pieces(about: str | None, subject: str | None, skills: dict[str, str | None]) -> dict[str, str | None]:
    """The updatable pieces, keyed `about`, `subject`, `skill:<name>`; None for one that is not there."""
    out = {"about": about, "subject": None if subject is None else subject.strip()}
    out.update({f"skill:{k}": v for k, v in skills.items()})
    return out


def _digest(text: str | None) -> str | None:
    return None if text is None else hashlib.sha256(text.encode("utf-8")).hexdigest()


def _subject_of(charter: str) -> str:
    _, mark, subject = charter.partition(hm.SUBJECT_MARK)
    return subject if mark else ""


def _installed(s: store.Expert, names) -> dict[str, str | None]:
    skills = {n: hm.read_text(hm.skill_path(s.home, n), None) for n in names}
    return _pieces(s.about, _subject_of(hm.read_text(os.path.join(s.home, "CLAUDE.md"))), skills)


#: The app's own commits whose text stands in for the record of an expert seeded before it (module docstring).
_APP_COMMITS = ("Created", "Specialists are now experts")


def _baselines(home: str, names) -> list[dict[str, str | None]]:
    """The pieces at each of the app's own commits in the home (`_APP_COMMITS`), the install first; [] when
    the home's history does not start with its install."""
    if not history._ready(home):
        return []

    def at(rev: str) -> dict[str, str | None]:
        def show(path: str) -> str | None:
            res = history._git(home, "show", f"{rev}:{path}")
            return res.stdout if res.returncode == 0 else None

        try:
            # `specialist.json` in a home installed before the rename (experts/migrate.py).
            about = json.loads(show(paths.MANIFEST) or show("specialist.json") or "{}").get("about")
        except ValueError:
            about = None
        return _pieces(about, _subject_of(show("CLAUDE.md") or ""),
                       {n: show(f".claude/skills/{n}/SKILL.md") for n in names})

    try:
        log = history._git(home, "log", "--first-parent", "--reverse", "--format=%H %s", "HEAD").stdout
        commits = [ln.split(" ", 1) for ln in log.splitlines() if " " in ln]
        if not commits or commits[0][1] != "Created":
            return []
        return [at(sha) for sha, subject in commits if subject in _APP_COMMITS]
    except (OSError, subprocess.SubprocessError):
        return []


def _write(s: store.Expert, piece: str, text: str) -> None:
    if piece == "about":
        s.about = text
        hm.write_json(os.path.join(s.home, paths.MANIFEST), s.manifest())
        hm.rewrite_charter(s.home, s.name, s.about)
    elif piece == "subject":
        hm.write_text(os.path.join(s.home, "CLAUDE.md"), hm.charter(s.name, s.about, text))
    else:
        hm.write_text(hm.skill_path(s.home, piece.removeprefix("skill:")), text)


def _refresh(key: str, record: dict | None) -> dict | None:
    """Bring one installed shipped expert up to this build's text where it is untouched; the key's new record,
    or None to leave the record as it is (nothing installed to update, or not this time)."""
    from fused_render.claude_agent import agent_module

    man, subject, skills = _shipped(key)
    if record:
        s = store.get(record.get("id") or "")
    else:
        s = store.find(man.get("name") or "")
    if s is None:
        return None  # deleted (stays deleted), or the user's own of that name was kept
    if next(agent_module()._live_runs_in(s.home, idle=True), None) is not None \
            or os.path.exists(paths.learn_dir(s.id)):
        return None  # a session or a learning run is writing here: the next pass
    names = set(skills)
    if record:
        names |= {p.removeprefix("skill:") for p in record.get("hashes", {}) if p.startswith("skill:")}
    new = _pieces(man.get("about"), subject, skills)
    have = _installed(s, sorted(names))
    if record:
        base = {p: {h} for p, h in (record.get("hashes") or {}).items()}
    else:
        olds = _baselines(s.home, sorted(names))
        # The shipped expert, not the user's own of the same name: some piece it was installed with is the
        # shipped text today.
        if not olds or not any(olds[0].get(p) is not None and olds[0].get(p) == t for p, t in new.items()):
            return None
        base = {p: {_digest(o.get(p)) for o in olds} for p in set().union(*olds)}
    hashes, changed = {}, []
    for piece in sorted(set(new) | set(base)):
        text, cur = new.get(piece), have.get(piece)
        untouched = _digest(cur) in base.get(piece, {None})
        if text is not None and untouched and cur != text:
            _write(s, piece, text)
            changed.append(piece)
            hashes[piece] = _digest(text)
        elif cur == text or untouched:
            hashes[piece] = _digest(cur)  # current, or as last shipped
        else:
            # The user's edit: a last-shipped hash stays, so it reads as edited next time too.
            hashes[piece] = next(iter(sorted(h for h in base.get(piece, ()) if h)), None)
    if changed:
        files = sorted(paths.MANIFEST if p == "about" else "CLAUDE.md" if p == "subject"
                       else os.path.join(".claude", "skills", p.removeprefix("skill:"), "SKILL.md")
                       for p in changed)
        history.commit(s.home, "Shipped update", sorted(set(files + (["CLAUDE.md"] if "about" in changed else []))))
        logger.info("experts: shipped update to %s: %s", s.name, ", ".join(changed))
    return {"id": s.id, "hashes": {p: h for p, h in hashes.items() if h is not None}}


def seed() -> None:
    with _SEED_LOCK:
        _seed()


def _seed() -> None:
    from fused_render import canvases
    from fused_render.shell import prefs

    # The Browser expert works through the chat's browser tools (macOS only):
    # where Browser tabs run without them (Linux) it would have nothing to do.
    gates = {"canvases": prefs.canvases_enabled(),
             "browser_tabs": prefs.browser_tabs_enabled() and sys.platform == "darwin"}

    def gate_on(key: str) -> bool:
        man = hm.read_json(os.path.join(SHIPPED, key, "expert.json"), {})
        return bool(gates.get(str(man.get("gate") or "canvases")))

    if not any(gates.values()):
        return
    marker = os.path.join(paths.state_root(), "seeded.json")
    ledger = os.path.join(paths.state_root(), "shipped.json")
    done = hm.read_json(marker, [])
    records = hm.read_json(ledger, {})
    records = records if isinstance(records, dict) else {}
    for key in sorted(set(os.listdir(SHIPPED)) - set(done)):
        if not gate_on(key):
            continue  # its switch is off: installed the first pass it is on
        man, subject, skills = _shipped(key)
        done.append(key)
        if store.find(man["name"]):  # the user has one by that name: theirs stands
            hm.write_json(marker, done)
            continue
        folder = canvases.canvases_base() if man.get("folder") == "canvases" else ""
        if folder:
            os.makedirs(folder, exist_ok=True)  # where the canvas copies go; none may be cloned yet
        s = store.create(man["name"], man["about"], folder, man["face"], subject=subject, skills=skills)
        hm.write_json(marker, done)
        records[key] = {"id": s.id, "hashes": {p: _digest(t) for p, t in
                                               _pieces(man["about"], subject, skills).items()}}
        hm.write_json(ledger, records)
    for key in sorted(set(done) & set(os.listdir(SHIPPED))):
        if not gate_on(key):
            continue
        try:
            rec = _refresh(key, records.get(key))
        except Exception:  # noqa: BLE001 - an update is best-effort; the expert as installed still works
            logger.warning("experts: shipped update of %s failed", key, exc_info=True)
            continue
        if rec is not None and rec != records.get(key):
            records[key] = rec
            hm.write_json(ledger, records)
