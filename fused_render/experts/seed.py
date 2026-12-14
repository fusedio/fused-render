"""The shipped experts (`shipped/<key>/`: `expert.json`, `subject.md` and `skills/*.md`).

Each is installed once, while Canvases is on: their subjects are canvases and the bucket the S3 tools read,
which the Canvases switch gates. `<root>/.state/seeded.json` lists the keys installed, so one the
user deletes stays deleted and one shipped later is still installed; one whose name the user already gave an
expert of their own is marked done and not installed. Its skills are the files in `skills/` (`# Title`, then a
`trigger:` line) turned into Claude Code skills whose description is the title and the trigger words. `"folder":
"canvases"` gives it the canvas copies folder, so a task in a canvas copy gets its guidance by itself.

**Updates.** A newer build's text for an installed shipped expert reaches it piece by piece (its `about`, its
subject, each skill), but only a piece still exactly as last shipped: one the user or a learning run changed is
theirs and stays. `<root>/.state/shipped.json` records, per key, the installed expert's id and a hash of each
piece as last shipped. An expert installed before that record existed is matched to its key by name, and its
home's first commit ("Created", the text it was installed with) stands in for the record, once that commit is
proved to be the shipped expert (one piece of it is the shipped text today) and not the user's own of the same
name. A deleted expert is never recreated, and one with a session open is left for the next pass.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import subprocess

from fused_render.experts import history, paths, store
from fused_render.experts import home as hm

logger = logging.getLogger(__name__)

SHIPPED = os.path.join(os.path.dirname(os.path.abspath(__file__)), "shipped")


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


def _first_commit(home: str, names) -> dict[str, str | None] | None:
    """The pieces as the home's first commit holds them (the install, for an expert seeded before the record),
    or None when there is no such commit to read."""
    if not history._ready(home):
        return None

    def show(path: str) -> str | None:
        res = history._git(home, "show", f"{root}:{path}")
        return res.stdout if res.returncode == 0 else None

    try:
        roots = history._git(home, "rev-list", "--max-parents=0", "HEAD").stdout.split()
        if len(roots) != 1 or history._git(home, "log", "-1", "--format=%s", roots[0]).stdout.strip() != "Created":
            return None
        root = roots[0]
        try:
            # `specialist.json` in a home installed before the rename (experts/migrate.py).
            about = json.loads(show(paths.MANIFEST) or show("specialist.json") or "{}").get("about")
        except ValueError:
            about = None
        skills = {n: show(f".claude/skills/{n}/SKILL.md") for n in names}
        return _pieces(about, _subject_of(show("CLAUDE.md") or ""), skills)
    except (OSError, subprocess.SubprocessError):
        return None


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
    if next(agent_module()._live_runs_in(s.home, idle=True), None) is not None:
        return None  # a session is writing here: the next pass
    names = set(skills)
    if record:
        names |= {p.removeprefix("skill:") for p in record.get("hashes", {}) if p.startswith("skill:")}
    new = _pieces(man.get("about"), subject, skills)
    have = _installed(s, sorted(names))
    if record:
        base = record.get("hashes") or {}
    else:
        first = _first_commit(s.home, sorted(names))
        # The shipped expert, not the user's own of the same name: some piece it was installed with is the
        # shipped text today.
        if first is None or not any(first.get(p) is not None and first.get(p) == t for p, t in new.items()):
            return None
        base = {p: _digest(t) for p, t in first.items()}
    hashes, changed = {}, []
    for piece in sorted(set(new) | set(base)):
        text, cur = new.get(piece), have.get(piece)
        untouched = _digest(cur) == base.get(piece)
        if text is not None and untouched and cur != text:
            _write(s, piece, text)
            changed.append(piece)
            hashes[piece] = _digest(text)
        else:
            # Kept as it is: the user's edit (its last shipped hash stays, so it reads as edited next time too),
            # or text already current.
            hashes[piece] = _digest(text) if cur == text else base.get(piece)
    if changed:
        history.commit(s.home, "Shipped update")
        logger.info("experts: shipped update to %s: %s", s.name, ", ".join(changed))
    return {"id": s.id, "hashes": {p: h for p, h in hashes.items() if h is not None}}


def seed() -> None:
    from fused_render import canvases
    from fused_render.shell import prefs

    if not prefs.canvases_enabled():
        return
    marker = os.path.join(paths.state_root(), "seeded.json")
    ledger = os.path.join(paths.state_root(), "shipped.json")
    done = hm.read_json(marker, [])
    records = hm.read_json(ledger, {})
    records = records if isinstance(records, dict) else {}
    for key in sorted(set(os.listdir(SHIPPED)) - set(done)):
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
        try:
            rec = _refresh(key, records.get(key))
        except Exception:  # noqa: BLE001 - an update is best-effort; the expert as installed still works
            logger.warning("experts: shipped update of %s failed", key, exc_info=True)
            continue
        if rec is not None and rec != records.get(key):
            records[key] = rec
            hm.write_json(ledger, records)
