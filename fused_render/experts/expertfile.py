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

An install never updates an expert already here: a taken name gets a number ("Canvas 2").
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil

from fused_render import appfile_container as container
from fused_render.experts import history, paths, store
from fused_render.experts import home as hm

log = logging.getLogger(__name__)

EXT = ".fusedexpert"
MAX_ENTRIES = 2000
MANIFEST_MAX_BYTES = 64 * 1024
FACE_MAX_BYTES = 4 * 1024
MANIFEST, SUBJECT, MEMORY, SKILLS = "expert.json", "subject.md", "memory.md", "skills/"


class ExpertFileError(ValueError):
    """Why the file cannot be opened or installed; the message is the sentence the route answers."""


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
    face = m.get("face") if isinstance(m.get("face"), dict) else None
    if face is not None and len(json.dumps(face)) > FACE_MAX_BYTES:
        face = None
    backend = m.get("backend") if m.get("backend") in store.BACKENDS else store.BACKENDS[0]
    return {"name": name, "about": about or f"What the {name} expert was exported with", "face": face,
            "backend": backend}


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
    return {"ok": True, **m, "install_name": _free_name(m["name"]), "run_backend": store.run_backend(m["backend"]),
            "subject": _text(_member(path, idx, SUBJECT, cap)).strip(), "skills": rows,
            "memory": bool(memory and memory["size"]), "memory_bytes": memory["size"] if memory else 0,
            "exported_at": str(idx.get("exported_at") or origin.get("exported_at") or "")}


def install(path: str, *, memory: bool) -> dict:
    """Make a new expert from the file at `path`; `memory` also brings what it remembers. `{ok, id, name}`."""
    idx = _index(path)
    skills = _layout(idx)
    m = _manifest(path, idx)
    cap = _text_cap()
    # Everything is read and verified before a home exists: a file that lies about one member installs nothing.
    subject = _text(_member(path, idx, SUBJECT, cap)).strip()
    files = [(rel, _member(path, idx, rel, cap)) for rels in skills.values() for rel in rels]
    remembered = _text(_member(path, idx, MEMORY, cap)) if memory else ""
    s = None
    for _ in range(20):  # a name taken between the look and the create takes the next number
        try:
            s = store.create(_free_name(m["name"]), m["about"], "", m["face"], subject=subject,
                             backend=store.run_backend(m["backend"]))
            break
        except store.Taken:
            continue
    if s is None:
        raise ExpertFileError("could not find a free name for this expert")
    try:
        root = os.path.join(s.home, ".claude", "skills")
        for rel, raw in files:
            target = os.path.normpath(os.path.join(root, *rel.split("/")[1:]))
            if os.path.commonpath([root, target]) != root:
                raise ExpertFileError(f"this is not a file an expert package carries: {rel}")
            os.makedirs(os.path.dirname(target), exist_ok=True)
            with open(target, "wb") as f:
                f.write(raw)
        if remembered.strip():
            hm.write_text(os.path.join(s.home, "memory.md"), remembered)
    except (OSError, ExpertFileError) as e:
        shutil.rmtree(s.home, ignore_errors=True)
        paths._reset()
        raise ExpertFileError(f"could not install this expert: {e}") from None
    history.commit(s.home, f"Installed from {os.path.basename(path)}", (os.path.join(".claude", "skills"), "memory.md"))
    log.info("expert %s installed from %s (skills: %d, memory: %s)", s.id, path, len(skills), bool(remembered.strip()))
    return {"ok": True, "id": s.id, "name": s.name}
