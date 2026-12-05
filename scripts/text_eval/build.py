#!/usr/bin/env python3
import fnmatch
import io
import json
import os
import secrets
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
OUT = Path(os.environ.get("TEXTABL_DIR", Path.home() / "work" / "fused-render-textabl"))
MAIN = "dc4d7539f"
MAIN_REPO = Path(subprocess.run(["git", "rev-parse", "--path-format=absolute", "--git-common-dir"], cwd=HERE,
                                capture_output=True, text=True, check=True).stdout.strip()).parent
REPLICATES = 3

TASKS = {
    "t1_terminal_path": {
        "fix": "68ae16bc6",
        "paths": ["fused_render/shell_integration.py"],
        "drop": ["tests/test_shell_integration_fused_path.py"],
        "cut_decision": "## D1518:",
        "regress": ["tests/test_shell_integration_shim_root.py"],
    },
    "t2_fused_hook": {
        "fix": "eb083943f",
        "paths": ["fused_render/claude_agent/agent.py",
                  "fused_render/claude_agent/permission_server.py",
                  "tests/test_claude_allow_denied.py"],
        "drop": [],
        "cut_decision": None,
        "regress": ["tests/test_claude_allow_denied.py"],
    },
}
PROCESS = [".claude/skills/*", ".claude/handoffs/*"]
DOMAIN = ["SPEC.md", "DECISIONS.md", "ARCHITECTURE.md", "CHAT_REDESIGN_SPEC.md",
          "SPEC-connect-oauth.md", "docs/*.md", "fused_render/index/specs/*.md",
          "frontend/src/apps/claude/README.md", "frontend/src/apps/claude/ann/README.md"]
CONDITIONS = {"A": PROCESS + DOMAIN, "B": DOMAIN, "C": []}


def git(*args, cwd=REPO, **kw):
    return subprocess.run(["git", *args], cwd=cwd, check=True, capture_output=True, **kw).stdout


def matches(path, patterns):
    return any(fnmatch.fnmatch(path, p) for p in patterns)


def extract(ref, dest, keep):
    with tarfile.open(fileobj=io.BytesIO(git("archive", ref))) as tar:
        members = [m for m in tar.getmembers() if keep(m.name)]
        tar.extractall(dest, members=members, filter="tar")


def text_under_test(path):
    return matches(path, PROCESS + DOMAIN)


def build_tree(task, cond, dest):
    spec = TASKS[task]
    extract("HEAD", dest, lambda p: not text_under_test(p) and not p.startswith("scripts/text_eval"))
    extract(MAIN, dest, lambda p: matches(p, CONDITIONS[cond]))
    diff = git("show", "--format=", spec["fix"], "--", *spec["paths"])
    subprocess.run(["git", "apply", "-R"], cwd=dest, input=diff, check=True)
    for rel in spec["drop"]:
        (dest / rel).unlink()
    decisions = dest / "DECISIONS.md"
    if spec["cut_decision"] and decisions.exists():
        text = decisions.read_text()
        start = text.index(spec["cut_decision"])
        end = text.find("\n## D", start + 1)
        decisions.write_text(text[:start].rstrip("\n") + "\n" + (text[end:] if end > 0 else ""))
    env = {**os.environ, "GIT_AUTHOR_NAME": "dev", "GIT_AUTHOR_EMAIL": "dev@example.com",
           "GIT_COMMITTER_NAME": "dev", "GIT_COMMITTER_EMAIL": "dev@example.com",
           "GIT_AUTHOR_DATE": "2026-12-04T12:00:00Z", "GIT_COMMITTER_DATE": "2026-12-04T12:00:00Z"}
    for args in (["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-qm", "base"]):
        subprocess.run(["git", *args], cwd=dest, check=True, env=env)
    return git("rev-parse", "HEAD^{tree}", cwd=dest).decode().strip()


def tree_files(dest):
    return dict(line.split("\t", 1)[::-1] for line in
                git("ls-tree", "-r", "HEAD", cwd=dest).decode().splitlines())


def check_only_text_differs(trees):
    base = tree_files(trees["C"])
    for cond in ("A", "B"):
        other = tree_files(trees[cond])
        changed = {p for p in base.keys() | other.keys() if base.get(p) != other.get(p)}
        stray = sorted(p for p in changed if not text_under_test(p))
        assert not stray, (cond, stray[:10])


def replicate_settings(rid, others):
    deny = [f"/{MAIN_REPO}/**", "//Applications/**",
            *([f"/{os.environ['TEXTABL_SCRATCH']}/**"] if os.environ.get("TEXTABL_SCRATCH") else []),
            f"/{OUT}/conditions/**", f"/{OUT}/meta/**", f"/{OUT}/grading/**",
            *(f"/{OUT}/runs/{o}/**" for o in others if o != rid)]
    return {"autoMemoryEnabled": False, "claudeMdExcludes": [str(Path.home() / ".claude" / "CLAUDE.md")],
            "sandbox": {"enabled": True, "autoAllowBashIfSandboxed": True},
            "permissions": {"allow": ["Bash"], "deny": [f"Read({d})" for d in deny]}}


def main():
    if OUT.exists():
        sys.exit(f"{OUT} exists; remove it to rebuild")
    shell_dist = REPO.parents[2] / "fused_render" / "static" / "shell-dist"
    plan, sizes = [], {}
    for task in TASKS:
        trees = {}
        for cond in CONDITIONS:
            dest = OUT / "conditions" / task / cond
            dest.mkdir(parents=True)
            trees[cond] = dest
            tree_sha = build_tree(task, cond, dest)
            files = tree_files(dest)
            sizes[f"{task}/{cond}"] = {
                "tree": tree_sha,
                "text_bytes": sum((dest / p).stat().st_size for p in files if text_under_test(p)),
                "text_files": sum(1 for p in files if text_under_test(p))}
            plan += [(task, cond) for _ in range(REPLICATES)]
        check_only_text_differs(trees)
    rng = secrets.SystemRandom()
    runs = [{"rid": secrets.token_hex(4), "task": t, "cond": c} for t, c in plan]
    rng.shuffle(runs)
    rids = [r["rid"] for r in runs]
    meta = OUT / "meta"
    (meta / "settings").mkdir(parents=True)
    (OUT / "runs").mkdir()
    for run in runs:
        dest = OUT / "runs" / run["rid"]
        subprocess.run(["cp", "-cR", str(OUT / "conditions" / run["task"] / run["cond"]), str(dest)], check=True)
        (dest / ".tmp").mkdir()
        with open(dest / ".git" / "info" / "exclude", "a") as f:
            f.write(".tmp/\n")
        if shell_dist.is_dir():
            subprocess.run(["cp", "-cR", str(shell_dist), str(dest / "fused_render" / "static" / "shell-dist")], check=True)
        subprocess.run(["uv", "venv", "-q", "--python", "3.12", ".venv"], cwd=dest, check=True)
        subprocess.run(["uv", "pip", "install", "-q", "--python", ".venv/bin/python", "-e", ".[dev]"], cwd=dest, check=True)
        (meta / "settings" / f"{run['rid']}.json").write_text(json.dumps(replicate_settings(run["rid"], rids)))
    (meta / "runs.json").write_text(json.dumps({"runs": runs, "conditions": sizes}, indent=1))
    print(json.dumps(sizes, indent=1))


if __name__ == "__main__":
    main()
