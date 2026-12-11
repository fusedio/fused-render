"""Export an expert as one `.fusedexpert` file (docs/experts.md §17).

The `.fused` container codec (appfile_container) with the `expert` kind key, the way a bot's `.fusedbot` is
(bots/package.py, whose text helpers this reuses). Members:

    expert.json               `{name, about, face, backend, model, effort}`: the manifest minus `id` and `folder`
    subject.md                the charter's `## Subject` section, when it has one
    skills/<name>/<file>      every regular file of every skill folder that has a SKILL.md
    memory.md                 only when the exporter ticked it (memory is private; default off)

`expert.json` and `subject.md` are the prompt: `CLAUDE.md` is `home.charter(name, about, subject)`, so the
template itself never travels. The member list is built by name, never by walking the home: its git history
holds old memory, and `inbox/`, `inbox-archive/`, `memory-archive.md` and `.expert/` stay on this machine.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import shutil
import tempfile
from datetime import datetime, timezone

from fused_render import _platform
from fused_render import appfile_container as container
from fused_render.experts import home as hm
from fused_render.experts import store

log = logging.getLogger(__name__)

EXT = ".fusedexpert"
SCOPE = ["about", "subject", "skills", "memory"]


def _bp():
    from fused_render.bots import package

    return package


def _expert(spec_id: str) -> store.Expert:
    s = store.get(spec_id)
    if s is None:
        raise KeyError(spec_id)
    return s


def _subject(home: str) -> str:
    _, mark, subject = hm.read_text(os.path.join(home, "CLAUDE.md")).partition(hm.SUBJECT_MARK)
    return subject.strip() if mark else ""


def _skill_files(home: str, skipped: list | None = None) -> list[tuple[str, list[tuple[str, str]]]]:
    """`[(skill, [(member path, abs path)])]`, sorted. A skill that cannot travel (a symlinked folder, no regular
    SKILL.md) and a file that cannot (a symlink, a path the container refuses) are left out and, when `skipped`
    is given, reported as `{"name", "problem"}`: one odd file must not fail the export, nor vanish silently.
    Dot-files and dot-folders (`.DS_Store`) are left out without a report."""
    def skip(name: str, problem: str) -> None:
        log.warning("expert export: %s skipped (%s)", name, problem)
        if skipped is not None:
            skipped.append({"name": name, "problem": problem})

    root = os.path.join(home, ".claude", "skills")
    if os.path.islink(root):
        skip("skills", "the skills folder is a symlink")
        return []
    try:
        names = sorted(n for n in os.listdir(root) if not n.startswith("."))
    except OSError:
        return []
    out = []
    for n in names:
        folder = os.path.join(root, n)
        if os.path.islink(folder) or not os.path.isdir(folder):
            skip(n, "not a real folder")
            continue
        if not _bp()._regular(os.path.join(folder, "SKILL.md")):
            skip(n, "it has no SKILL.md")
            continue
        files = []
        for dirpath, dirnames, filenames in os.walk(folder, followlinks=False):
            for d in list(dirnames):  # os.walk lists a symlinked folder here and never enters it
                if os.path.islink(os.path.join(dirpath, d)):
                    skip(f"{n}/" + os.path.relpath(os.path.join(dirpath, d), folder).replace(os.sep, "/"), "a symlink")
            dirnames[:] = sorted(d for d in dirnames if not d.startswith(".")
                                 and not os.path.islink(os.path.join(dirpath, d)))
            for f in sorted(filenames):
                if f.startswith("."):
                    continue
                full = os.path.join(dirpath, f)
                rel = f"skills/{n}/" + os.path.relpath(full, folder).replace(os.sep, "/")
                try:
                    rel.encode("utf-8")
                    problem = None if _bp()._regular(full) else "not a regular file"
                except UnicodeEncodeError:
                    problem = "file name is not valid UTF-8"
                problem = problem or container.path_problem(rel)
                if problem:
                    skip(rel[len("skills/"):], problem)
                else:
                    files.append((rel, full))
        out.append((n, files))
    return out


def _memory_path(home: str) -> str:
    return os.path.join(home, "memory.md")


def _default_name(name: str) -> str:
    from fused_render.bots.paths import slug

    return f"{slug(name) if slug(name) != 'app' else 'expert'}{EXT}"


def _file_name(file_name: str | None, name: str) -> str:
    """A bare `<x>.fusedexpert` name: no directory, no leading dot; blank falls back to the plan's default."""
    base = os.path.basename((file_name or "").strip()).lstrip(".").strip()
    if not base:
        return _default_name(name)
    return base if base.lower().endswith(EXT) else base + EXT


def plan(spec_id: str, *, memory: bool = True) -> dict:
    """What the export dialog shows before Export: what always travels, how big memory is, and likely secrets in
    the text that would travel. Read-only. `memory=False` (an app's packed file, `owned.pack`, which never carries
    memory) leaves memory out of the scan and the sizes."""
    bp = _bp()
    s = _expert(spec_id)
    subject = _subject(s.home)
    hits: list = []
    bp._scan("about", s.about, hits)
    bp._scan("subject", subject, hits)
    skipped: list = []
    skills, skills_bytes = [], 0
    for name, files in _skill_files(s.home, skipped):
        skills_bytes += sum(bp._size(p) for _rel, p in files)
        text = bp._read_text(hm.skill_path(s.home, name))
        skills.append({"name": name, "description": hm.frontmatter(text).get("description", ""), "files": len(files)})
        for rel, p in files:
            bp._scan(rel, bp._read_text(p), hits)
    text_bytes = skills_bytes + len(subject.encode("utf-8"))
    mpath = _memory_path(s.home)
    memory_bytes = bp._size(mpath) if memory and bp._regular(mpath) else 0
    if memory_bytes:
        bp._scan("memory", bp._read_text(mpath), hits)
    text_problem = memory_text_problem = None
    if text_bytes > bp.TEXT_MAX_BYTES:
        text_problem = f"skills are {text_bytes} bytes; the cap is {bp.TEXT_MAX_BYTES}"
    elif memory_bytes and text_bytes + memory_bytes > bp.TEXT_MAX_BYTES:
        memory_text_problem = (f"skills and memory together are {text_bytes + memory_bytes} bytes; the cap is "
                               f"{bp.TEXT_MAX_BYTES}")
    return {"ok": True, "name": s.name, "about": s.about, "backend": s.backend, "file_name": _default_name(s.name),
            "subject": subject, "skills": skills, "skills_bytes": skills_bytes, "skills_skipped": skipped,
            "text_bytes": text_bytes + len(_manifest(s)), "memory_bytes": memory_bytes, "secrets": hits,
            "secrets_scope": SCOPE, "text_problem": text_problem, "memory_text_problem": memory_text_problem}


def _manifest(s: store.Expert) -> bytes:
    public = {"name": s.name, "about": s.about, "face": s.face, "backend": s.backend, "model": s.model,
              "effort": s.effort}
    return (json.dumps(public, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def _members(s: store.Expert, memory: bool) -> tuple[list[tuple[str, str | bytes]], bool]:
    """`(members, with_memory)`: what a package of `s` carries. Raises ValueError over the text cap."""
    bp = _bp()
    members: list[tuple[str, str | bytes]] = [("expert.json", _manifest(s))]
    subject = _subject(s.home)
    text_bytes = len(subject.encode("utf-8"))
    if subject:
        members.append(("subject.md", (subject + "\n").encode("utf-8")))
    for _name, files in _skill_files(s.home):
        for rel, p in files:
            members.append((rel, p))
            text_bytes += bp._size(p)
    mpath = _memory_path(s.home)
    with_memory = bool(memory) and bp._regular(mpath) and bp._size(mpath) > 0
    if with_memory:
        members.append(("memory.md", mpath))
        text_bytes += bp._size(mpath)
    if text_bytes > bp.TEXT_MAX_BYTES:
        what = "skills and memory are" if with_memory else "skills are"
        raise ValueError(f"{what} too large to export ({text_bytes} bytes > {bp.TEXT_MAX_BYTES})")
    return members, with_memory


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds").replace("+00:00", "Z")


def write(spec_id: str, *, memory: bool, file_name: str | None, dest_dir: str) -> str:
    """Write the expert as a `.fusedexpert` under `dest_dir` and return its path. Built in a scratch dir beside
    the destination and placed under a free name once complete, never over an existing file."""
    from fused_render.server.routers.appfile import _unique_export_path

    bp = _bp()
    s = _expert(spec_id)
    members, with_memory = _members(s, memory)
    try:
        os.makedirs(dest_dir, exist_ok=True)
        scratch = tempfile.mkdtemp(prefix=".fusedexpert-", dir=dest_dir)
    except OSError as e:
        raise ValueError(f"cannot write under {dest_dir}: {e}")
    try:
        now = _now()
        index = {"name": s.name, "about": s.about, "exported_at": now, "memory": with_memory,
                 "origin": {"expert_id": s.id, "exported_at": now}}
        tmp = os.path.join(scratch, "package" + EXT)
        try:
            container.write(tmp, index, members, kind="expert")
        except container.ContainerError as e:
            raise ValueError(str(e))
        except OSError as e:
            raise ValueError(f"could not write the package: {e}")
        final = bp._place(tmp, dest_dir, _file_name(file_name, s.name), _unique_export_path)
    finally:
        shutil.rmtree(scratch, ignore_errors=True)
    log.info("expert %s exported to %s (memory: %s)", s.id, final, with_memory)
    return final


# ------------------------------------------------------- an app's packed file ---
# `owned.pack` writes an app's expert to one fixed path in the app folder, over the file already there, on every
# export of the app. A file whose content has not changed is left alone: its `exported_at` would change every
# time, and the app folder is a git repo the user commits.
def _public_digest(origin_id: object, memory: bool, rows: list[tuple[str, str]]) -> str:
    """sha256 over what a package carries: its lineage, whether it holds memory, and each member's path and hash
    (`expert.json` holds the name, about, face and agent, so a rename alone is a change). Not `exported_at`."""
    h = hashlib.sha256(json.dumps([str(origin_id or ""), bool(memory)]).encode("utf-8"))
    for rel, sha in sorted(rows):
        h.update(b"\0" + rel.encode("utf-8", errors="replace") + b"\0" + sha.encode())
    return h.hexdigest()


def packed_digest(path: str) -> str | None:
    """`_public_digest` of the `.fusedexpert` at `path` from its index alone (no member is read), or None when
    there is no such file or it is not one."""
    from fused_render.experts import expertfile

    try:
        if not _bp()._regular(path):
            return None
        idx = expertfile._index(path)
    except (OSError, ValueError):
        return None
    origin = idx.get("origin") if isinstance(idx.get("origin"), dict) else {}
    rows = [(str(f.get("path")), str(f.get("sha256"))) for f in idx.get("files") or [] if isinstance(f, dict)]
    return _public_digest(origin.get("expert_id"), bool(idx.get("memory")), rows)


def _member_sha(src: str | bytes) -> str:
    if isinstance(src, bytes):
        return hashlib.sha256(src).hexdigest()
    h = hashlib.sha256()
    with open(src, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def write_to(spec_id: str, dest_path: str, *, memory: bool = False, origin_id: str | None = None) -> str | None:
    """Write the expert as a `.fusedexpert` at exactly `dest_path`, replacing the file there, and return the path;
    None when the file there already carries the same content (`packed_digest`), which is then left untouched.
    `origin_id` is the lineage the index names (`origin.expert_id`), the expert's own id by default: an app's
    packed file names the id the app declares, so it stays the same lineage after its author moves Macs.

    Built in a dot-named temp file in the same folder and moved over the old one with `os.replace`, so a reader
    (an export walking the app) sees the old file or the new one, never half of one. Raises ValueError."""
    s = _expert(spec_id)
    members, with_memory = _members(s, memory)
    lineage = origin_id or s.id
    try:
        want = _public_digest(lineage, with_memory, [(rel, _member_sha(src)) for rel, src in members])
    except OSError as e:
        raise ValueError(f"could not read the expert's files: {e}")
    if packed_digest(dest_path) == want:
        return None
    folder = os.path.dirname(os.path.abspath(dest_path))
    try:
        fd, tmp = tempfile.mkstemp(prefix=".fusedexpert-", suffix=".tmp", dir=folder)
        os.close(fd)
    except OSError as e:
        raise ValueError(f"cannot write under {folder}: {e}")
    try:
        now = _now()
        index = {"name": s.name, "about": s.about, "exported_at": now, "memory": with_memory,
                 "origin": {"expert_id": lineage, "exported_at": now}}
        try:
            container.write(tmp, index, members, kind="expert")
            _platform.replace(tmp, dest_path)
        except container.ContainerError as e:
            raise ValueError(str(e))
        except OSError as e:
            raise ValueError(f"could not write the package: {e}")
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)
    log.info("expert %s packed to %s (lineage %s)", s.id, dest_path, lineage)
    return dest_path
