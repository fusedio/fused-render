"""Open a `.fusedexpert` file and install the expert it carries (docs/experts.md §17).

The reading half of `package.py`: `probe` says what the file holds without writing anything, `install` makes a
NEW expert from it. The file is untrusted, and its skills and memory become what an agent reads, so:

- only the members `package.write` produces are accepted (`expert.json`, `subject.md`, `memory.md`,
  `skills/<name>/<file>`); anything else refuses the whole file, as does a dot-name anywhere in a skill path
  (the export leaves those out, so one was not written by it) and two paths that differ only by case;
- every member is read whole, checked against its declared size and hash, before a home is created;
- the same 1 MiB text cap the export holds (`bots/package.TEXT_MAX_BYTES`) bounds the total;
- `id`, `folder`, permissions and settings never come from the file: the home is `store.create`'s, with its own
  `.claude/settings.json`.

The package's lineage is its index's `origin.expert_id` (the exported expert's id). `probe` says whether that
expert is already here (`_find_match`: the expert with that id, else one installed from the same lineage, which
its private `.expert/origin.json` records) and how it compares (`_digest`): `new`, `same`, `update`, or
`diverged` (edited here since it was installed). `install` then makes a new expert (a taken name gets a number,
"Canvas 2") or, mode `update`, replaces the matched one's about, face, subject and skills in place. This is the
`.fusedbot` contract (bots/botfile.py, docs/bots.md §17).
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
import time

from fused_render import appfile_container as container
from fused_render.experts import history, paths, store
from fused_render.experts import home as hm

log = logging.getLogger(__name__)

EXT = ".fusedexpert"
MAX_ENTRIES = 2000
MANIFEST_MAX_BYTES = 64 * 1024
FACE_MAX_BYTES = 4 * 1024
MANIFEST, SUBJECT, MEMORY, SKILLS = "expert.json", "subject.md", "memory.md", "skills/"
ORIGIN_FILE = "origin.json"  # under the home's private `.expert/` (gitignored): what this expert was installed from
INSTALL_MODES = ("new", "update")
STOP_WAIT_S = 20.0  # how long a forced update waits for the stopped sessions and learning run to be gone
_ID_RE = re.compile(r"[A-Za-z0-9_-]{1,64}")


class ExpertFileError(ValueError):
    """Why the file cannot be opened or installed; the message is the sentence the route answers."""


class Busy(ExpertFileError):
    """The expert to update has a turn open or is learning; the route answers 409 `{busy: true}` and the page
    offers to stop it (`force`)."""


def _text_cap() -> int:
    from fused_render.bots import package

    return package.TEXT_MAX_BYTES


def _index(path: str) -> dict:
    if not path or not os.path.isabs(path):
        raise ExpertFileError(f"path must be an absolute {EXT} file path")
    if not os.path.isfile(path):
        raise ExpertFileError(f"no such file: {path}")
    cap = _text_cap() + MANIFEST_MAX_BYTES
    try:
        return container.read_index(path, max_entries=MAX_ENTRIES, max_entry_bytes=cap, max_total_bytes=cap,
                                    kind="expert")
    except container.ContainerError as e:
        raise ExpertFileError(str(e)) from None


def _member(path: str, idx: dict, rel: str, cap: int) -> bytes | None:
    """A member's bytes, verified against its declared size and hash; None when absent."""
    entry = container.find(idx, rel)
    if entry is None:
        return None
    if entry["size"] > cap:
        raise ExpertFileError(f"{rel} is larger than {cap} bytes")
    try:
        raw = container.read_member(path, idx, rel, cap)
    except container.ContainerError as e:
        raise ExpertFileError(str(e)) from None
    if raw is None or len(raw) != entry["size"] or hashlib.sha256(raw).hexdigest() != entry["sha256"]:
        raise ExpertFileError(f"{rel} does not match its declared size or hash")
    return raw


def _layout(idx: dict) -> dict[str, list[str]]:
    """`{skill name: [member path]}` after checking every member is one the export writes."""
    skills: dict[str, list[str]] = {}
    folded: set[str] = set()
    total = 0
    for f in idx["files"]:
        rel = f["path"]
        if rel.lower() in folded:
            raise ExpertFileError(f"two files in this package differ only by case: {rel}")
        folded.add(rel.lower())
        total += f["size"]
        if rel in (MANIFEST, SUBJECT, MEMORY):
            continue
        parts = rel.split("/")
        if parts[0] + "/" != SKILLS or len(parts) < 3 or any(p.startswith(".") for p in parts):
            raise ExpertFileError(f"this is not a file an expert package carries: {rel}")
        skills.setdefault(parts[1], []).append(rel)
    if container.find(idx, MANIFEST) is None:
        raise ExpertFileError(f"this expert package has no {MANIFEST}")
    if total > _text_cap() + MANIFEST_MAX_BYTES:
        raise ExpertFileError("this expert package is too large to install")
    seen: dict[str, str] = {}
    for name in skills:
        if seen.setdefault(name.lower(), name) != name:
            raise ExpertFileError(f"two skills in this package differ only by case: {name}")
        if f"{SKILLS}{name}/SKILL.md" not in skills[name]:
            raise ExpertFileError(f"the skill {name} has no SKILL.md")
    return dict(sorted(skills.items()))


def _manifest(path: str, idx: dict) -> dict:
    raw = _member(path, idx, MANIFEST, MANIFEST_MAX_BYTES)
    try:
        m = json.loads(raw.decode("utf-8"))
    except (ValueError, AttributeError):
        m = None
    if not isinstance(m, dict):
        raise ExpertFileError(f"{MANIFEST} in this package is not a JSON object")
    name = " ".join(str(m.get("name") or idx.get("name") or "").split())[:store.NAME_MAX]
    about = " ".join(str(m.get("about") or idx.get("about") or "").split())[:store.ABOUT_MAX]
    if not name:
        raise ExpertFileError("this expert package does not name its expert")
    face = _face(m.get("face"))
    backend = m.get("backend") if m.get("backend") in store.BACKENDS else store.BACKENDS[0]
    # The pair is advisory: a package from before the fields, or one naming a model this agent does not run,
    # installs on the agent's default pair (`_pick`).
    model = m.get("model") if isinstance(m.get("model"), str) else ""
    effort = m.get("effort") if isinstance(m.get("effort"), str) else store.DEFAULT_EFFORT
    return {"name": name, "about": about or f"What the {name} expert was exported with", "face": face,
            "backend": backend, "model": model, "effort": effort}


def _pick(m: dict, backend: str) -> dict:
    """The model and effort an install runs the expert on: the package's when `backend` (the agent it installs
    on, `store.run_backend`) accepts them, else that agent's defaults."""
    from fused_render.agent_backends import registry

    model = str(m.get("model") or "")
    if not model or not store._MODEL_RE.fullmatch(model) or registry.foreign_model_error(backend, model):
        model = store.default_model(backend)
    effort = str(m.get("effort") or "")
    if effort and effort not in registry.get(backend).efforts:
        effort = store.default_effort(backend)
    return {"model": model, "effort": effort}


def _face(face) -> dict | None:
    return face if isinstance(face, dict) and len(json.dumps(face)) <= FACE_MAX_BYTES else None


# ------------------------------------------------------------------ lineage ---
def _package_id(idx: dict) -> str | None:
    """The exported expert's id, or None for a package that names none (it matches nothing)."""
    origin = idx.get("origin") if isinstance(idx.get("origin"), dict) else {}
    v = origin.get("expert_id")
    return v if isinstance(v, str) and _ID_RE.fullmatch(v) else None


def _origin_path(home: str) -> str:
    return os.path.join(home, paths.APP_DIR, ORIGIN_FILE)


def _origin(home: str) -> dict:
    o = hm.read_json(_origin_path(home), None)
    return o if isinstance(o, dict) else {}


def _find_match(pkg_id: str | None) -> store.Expert | None:
    """The expert already here for a package: the one whose id IS the package's (the exported expert itself),
    else the first, by name, that was installed from the same lineage."""
    if not pkg_id:
        return None
    return store.get(pkg_id) or next((s for s in store.all() if _origin(s.home).get("expert_id") == pkg_id), None)


def _digest(about: str, face, subject: str, skills: list[tuple[str, str]]) -> str:
    """The same / update / diverged oracle: sha256 over what an update replaces (about, face, subject, every skill
    file as path, NUL, sha256). Not the name (an install may have numbered it), the agent or the folder, which an
    update leaves alone. One function for both sides, so an expert right after its install digests like its file."""
    about = " ".join((about or "").split())[:store.ABOUT_MAX]
    h = hashlib.sha256(json.dumps([about, _face(face), (subject or "").strip()], sort_keys=True,
                                  ensure_ascii=False).encode("utf-8"))
    for rel, sha in sorted(skills):
        h.update(b"\0" + rel.encode("utf-8", errors="replace") + b"\0" + sha.encode())
    return h.hexdigest()


def _package_digest(idx: dict, m: dict, subject: str, skills: dict[str, list[str]]) -> str:
    return _digest(m["about"], m["face"], subject,
                   [(rel, container.find(idx, rel)["sha256"]) for rels in skills.values() for rel in rels])


def _file_sha(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def _disk_digest(s: store.Expert) -> str:
    """`_digest` of an expert here, over the files its export would carry (`package._skill_files`)."""
    from fused_render.experts import package

    files = [(rel, _file_sha(p)) for _name, rows in package._skill_files(s.home) for rel, p in rows]
    return _digest(s.about, s.face, package._subject(s.home), files)


def _match_block(idx: dict, m: dict, subject: str, skills: dict[str, list[str]]) -> dict:
    """The probe's `expert` block, `{state, existing, edited_here}`: `new` no match; `same` a match whose digest
    equals the package's; `update` one that differs and was not edited here since its install (or is the exported
    expert itself); `diverged` one edited here since (an update replaces those edits)."""
    s = _find_match(_package_id(idx))
    if s is None:
        return {"state": "new", "existing": None, "edited_here": False}
    try:
        have = _disk_digest(s)
    except OSError:  # unreadable now: never "same", and the page still offers both
        log.warning("expert package: could not digest %s", s.id, exc_info=True)
        have = ""
    stamped = _origin(s.home).get("public_sha")
    edited = isinstance(stamped, str) and stamped != have
    state = "same" if have == _package_digest(idx, m, subject, skills) else "diverged" if edited else "update"
    return {"state": state, "edited_here": edited, "existing": {"id": s.id, "name": s.name, "face": s.face}}


def _stamp(home: str, idx: dict, digest: str) -> None:
    """Record what the home was installed from: the next probe of this lineage finds it and knows its edits."""
    origin = idx.get("origin") if isinstance(idx.get("origin"), dict) else {}
    try:
        hm.write_json(_origin_path(home), {"expert_id": _package_id(idx), "public_sha": digest,
                                           "exported_at": str(idx.get("exported_at") or origin.get("exported_at") or "")})
    except OSError:  # the expert is installed all the same; it just reads as `new` to a later package
        log.warning("expert package: origin not recorded in %s", home, exc_info=True)


def _text(raw: bytes | None) -> str:
    return (raw or b"").decode("utf-8", errors="replace")


def _free_name(name: str) -> str:
    """`name`, or `name 2`, `name 3`, … when an expert here already has it."""
    if store.find(name) is None:
        return name
    n = 2
    while True:
        tail = f" {n}"
        candidate = name[:store.NAME_MAX - len(tail)].rstrip() + tail
        if store.find(candidate) is None:
            return candidate
        n += 1


def probe(path: str) -> dict:
    """What installing the file at `path` would make. Read-only."""
    idx = _index(path)
    skills = _layout(idx)
    m = _manifest(path, idx)
    cap = _text_cap()
    rows = []
    for name, files in skills.items():
        text = _text(_member(path, idx, f"{SKILLS}{name}/SKILL.md", cap))
        rows.append({"name": name, "description": hm.frontmatter(text).get("description", ""), "files": len(files)})
    memory = container.find(idx, MEMORY)
    origin = idx.get("origin") if isinstance(idx.get("origin"), dict) else {}
    subject = _text(_member(path, idx, SUBJECT, cap)).strip()
    return {"ok": True, **m, "install_name": _free_name(m["name"]), "run_backend": store.run_backend(m["backend"]),
            "subject": subject, "skills": rows, "expert": _match_block(idx, m, subject, skills),
            "memory": bool(memory and memory["size"]), "memory_bytes": memory["size"] if memory else 0,
            "exported_at": str(idx.get("exported_at") or origin.get("exported_at") or "")}


def _write_skills(root: str, files: list[tuple[str, bytes]]) -> None:
    """Write the package's `skills/<name>/<file>` members under `root` (a skills folder being built)."""
    for rel, raw in files:
        target = os.path.normpath(os.path.join(root, *rel.split("/")[1:]))
        if os.path.commonpath([root, target]) != root:
            raise ExpertFileError(f"this is not a file an expert package carries: {rel}")
        os.makedirs(os.path.dirname(target), exist_ok=True)
        with open(target, "wb") as f:
            f.write(raw)


def install(path: str, *, memory: bool, mode: str = "new", target: str | None = None, force: bool = False) -> dict:
    """Install the file at `path`: mode `new` makes a new expert, `update` replaces `target` (the expert the
    probe matched) in place; `force` first stops that expert when it is working. `memory` also brings what it
    remembers. `{ok, id, name, updated}`."""
    if mode not in INSTALL_MODES:
        raise ExpertFileError("mode must be new or update")
    idx = _index(path)
    skills = _layout(idx)
    m = _manifest(path, idx)
    cap = _text_cap()
    # Everything is read and verified before anything here changes: a file that lies about one member installs nothing.
    subject = _text(_member(path, idx, SUBJECT, cap)).strip()
    files = [(rel, _member(path, idx, rel, cap)) for rels in skills.values() for rel in rels]
    remembered = _text(_member(path, idx, MEMORY, cap)) if memory else ""
    digest = _package_digest(idx, m, subject, skills)
    if mode == "update":
        return _install_update(path, idx, m, subject, files, remembered, digest, target, force)
    s = None
    for _ in range(20):  # a name taken between the look and the create takes the next number
        try:
            backend = store.run_backend(m["backend"])
            s = store.create(_free_name(m["name"]), m["about"], "", m["face"], subject=subject,
                             backend=backend, **_pick(m, backend))
            break
        except store.Taken:
            continue
    if s is None:
        raise ExpertFileError("could not find a free name for this expert")
    try:
        _write_skills(os.path.join(s.home, ".claude", "skills"), files)
        if remembered.strip():
            hm.write_text(os.path.join(s.home, "memory.md"), remembered)
    except (OSError, ExpertFileError) as e:
        shutil.rmtree(s.home, ignore_errors=True)
        paths._reset()
        raise ExpertFileError(f"could not install this expert: {e}") from None
    _stamp(s.home, idx, digest)
    history.commit(s.home, f"Installed from {os.path.basename(path)}", (os.path.join(".claude", "skills"), "memory.md"))
    log.info("expert %s installed from %s (skills: %d, memory: %s)", s.id, path, len(files), bool(remembered.strip()))
    return {"ok": True, "id": s.id, "name": s.name, "updated": False}


def _busy(s: store.Expert) -> bool:
    from fused_render.experts import update

    return bool(store.live_runs(s.home)) or update.learning(s.home)


def _refuse_busy(s: store.Expert) -> None:
    if _busy(s):
        raise Busy(f"{s.name} is working; wait for it to finish, or stop it, before updating it")


def _stop(s: store.Expert) -> None:
    """End every session of the expert, as deleting it does (`store.delete`): the ones in its home (the main
    chat, breakouts; idle ones too, so none goes on with the skills it loaded) and its learning run, whose
    watcher then drops the run's tree without landing it (the notes it was reading wait for the next run). Then
    wait for both to be gone; `Busy` when they are not in `STOP_WAIT_S`."""
    from fused_render.claude_agent import agent_module

    agent = agent_module()
    for folder in (s.home, paths.learn_dir(s.id)):
        for run in agent._live_runs_in(folder, idle=True):
            agent._cancel_run(run["run_id"], interrupt_first=False)
    until = time.monotonic() + STOP_WAIT_S
    while _busy(s):
        if time.monotonic() > until:
            raise Busy(f"{s.name} did not stop in time; try again in a moment")
        time.sleep(0.25)
    log.info("expert %s stopped for a forced update", s.id)


def _install_update(path: str, idx: dict, m: dict, subject: str, files: list[tuple[str, bytes]], remembered: str,
                    digest: str, target, force: bool = False) -> dict:
    """Update the matched expert in place: about, face, subject and the whole skills folder are REPLACED by the
    package's (its history keeps what was there); memory only when asked. Its id, name unless the package's is
    free, folder, agent, chats, inbox and learning stay. Refused (`Busy`) while it has a turn open or is learning,
    unless `force`, which stops it first (`_stop`)."""
    s = _find_match(_package_id(idx))
    if not isinstance(target, str) or s is None or s.id != target:
        raise ExpertFileError("that expert did not come from this package; install it as a new expert")
    if force and _busy(s):
        _stop(s)
    _refuse_busy(s)
    other = store.find(m["name"])
    name = m["name"] if other is None or other.id == s.id else s.name  # a name another expert holds stays theirs
    root = os.path.join(s.home, ".claude", "skills")
    os.makedirs(os.path.dirname(root), exist_ok=True)
    fresh = tempfile.mkdtemp(prefix=".skills-new-", dir=os.path.dirname(root))
    old = fresh + "-old"
    try:
        # The new folder is built beside the old one and swapped in whole: a failed write leaves the expert as it was.
        _write_skills(fresh, files)
        if os.path.lexists(root):
            os.rename(root, old)
        os.rename(fresh, root)
    except (OSError, ExpertFileError) as e:
        shutil.rmtree(fresh, ignore_errors=True)
        if os.path.lexists(old) and not os.path.lexists(root):
            os.rename(old, root)
        raise ExpertFileError(f"could not update {s.name}: {e}") from None
    if os.path.islink(old):
        os.unlink(old)
    else:
        shutil.rmtree(old, ignore_errors=True)
    try:
        s = store.update(s.id, name=name, about=m["about"], face=m["face"])
        hm.write_text(os.path.join(s.home, "CLAUDE.md"), hm.charter(s.name, s.about, subject))
        if remembered.strip():
            hm.write_text(os.path.join(s.home, "memory.md"), remembered)
    except (OSError, ValueError, KeyError) as e:
        raise ExpertFileError(f"could not update {s.name}: {e}") from None
    _stamp(s.home, idx, digest)
    history.commit(s.home, f"Updated from {os.path.basename(path)}",
                   (os.path.join(".claude", "skills"), "memory.md", "CLAUDE.md"))
    log.info("expert %s updated from %s (skills: %d, memory: %s)", s.id, path, len(files), bool(remembered.strip()))
    return {"ok": True, "id": s.id, "name": s.name, "updated": True}
