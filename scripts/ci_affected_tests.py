#!/usr/bin/env python3
"""Pick the tests a change can affect, for CI on pull requests and main pushes.

    python scripts/ci_affected_tests.py --base <sha> --kind python   # pytest paths
    python scripts/ci_affected_tests.py --base <sha> --kind bun      # bun test paths

Prints one path per line (repo-relative for python, frontend-relative for bun),
`ALL` when the whole suite must run, or nothing when no test is affected.

Best effort by design: it errs toward running MORE. A test is picked when

  * it changed itself;
  * it imports a changed module, directly or through any chain of imports
    (python: an AST walk over fused_render/, tests/ and scripts/; bun: the
    import/export/require specifiers under frontend/src, with tsconfig's @
    aliases);
  * its text names a changed file (basename plus its parent folder for
    python, basename alone for bun) — the source-text and policy tests that
    read a file instead of importing it;
  * (python) a frontend file changed and the test reads frontend/ at all
    (the storage allowlist, the theme lint, ...).

It answers ALL when the change touches shared test setup or this script, when
a changed fused_render/*.py has no test reaching it (a module only exercised
through something the graph cannot see), when the base commit is unknown, or
when the diff is too large to be worth narrowing. Stdlib only: it runs before
anything is installed.
"""
from __future__ import annotations

import argparse
import ast
import os
import re
import subprocess
import sys
from collections import defaultdict, deque

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
FRONTEND = os.path.join(ROOT, "frontend")
MAX_CHANGED = 300

# Any change here can move every test's result.
RUN_ALL_COMMON = {
    "scripts/ci_affected_tests.py",
    ".github/workflows/test.yml",
}
RUN_ALL_PYTHON = {
    "pyproject.toml",
    "uv.lock",
    ".github/actions/locked-constraints/action.yml",
    "tests/conftest.py",
}
RUN_ALL_BUN = {
    "frontend/package.json",
    "frontend/package-lock.json",
    "frontend/bun.lock",
    "frontend/bunfig.toml",
    "frontend/tsconfig.json",
    "frontend/src/platform/lib/testPreload.ts",
    "frontend/src/platform/lib/testDomShim.ts",
}

ZERO_SHA = re.compile(r"^0+$")
BASE_HEAD = ["", "HEAD"]  # set by main(); read by only_version_changed
# A python test that walks the shell sources (storage allowlist, theme lint...).
FRONTEND_READER = re.compile(r"frontend.{0,8}src")


def git(*args: str) -> str:
    return subprocess.run(["git", *args], cwd=ROOT, check=True,
                          capture_output=True, text=True).stdout


def changed_files(base: str, head: str = "HEAD") -> list[str] | None:
    """Files changed between `base` and `head`, or None if base is unusable."""
    if not base or ZERO_SHA.match(base):
        return None
    try:
        git("cat-file", "-e", base + "^{commit}")
        out = git("diff", "--name-only", f"{base}...{head}")
    except subprocess.CalledProcessError:
        return None
    return [line for line in out.splitlines() if line]


def read(path: str) -> str:
    try:
        with open(path, encoding="utf-8", errors="replace") as fh:
            return fh.read()
    except OSError:
        return ""


def walk(top: str, exts: tuple[str, ...]) -> list[str]:
    out = []
    for dirpath, dirnames, filenames in os.walk(top):
        dirnames[:] = [d for d in dirnames if d not in ("node_modules", "__pycache__", ".git", "shell-dist")]
        for name in filenames:
            if name.endswith(exts):
                out.append(os.path.relpath(os.path.join(dirpath, name), ROOT))
    return out


# ---------------------------------------------------------------- python ----

def py_module_name(rel: str) -> str:
    """fused_render/a/b.py -> fused_render.a.b; tests/_x.py -> _x (tests/ is on sys.path)."""
    mod = rel[:-3].replace(os.sep, "/")
    if mod.endswith("/__init__"):
        mod = mod[: -len("/__init__")]
    if mod.startswith("tests/"):
        mod = mod[len("tests/"):]
    return mod.replace("/", ".")


def module_level(body: list[ast.stmt]) -> list[ast.stmt]:
    """Statements run at import time: the module body and its if/try blocks.

    Imports inside functions are left out on purpose. Most of them exist to
    break cycles or defer heavy optional dependencies, and following them
    links nearly every module to nearly every test (about two thirds of the
    suite for any change), which defeats the point of selecting.
    """
    out: list[ast.stmt] = []
    for node in body:
        out.append(node)
        if isinstance(node, ast.If):
            out += module_level(node.body) + module_level(node.orelse)
        elif isinstance(node, ast.Try):
            out += module_level(node.body) + module_level(node.orelse) + module_level(node.finalbody)
            for handler in node.handlers:
                out += module_level(handler.body)
    return out


def py_graph() -> tuple[dict[str, str], dict[str, set[str]]]:
    """Module name -> file, and reverse deps: module -> modules that import it."""
    files = [f for top in ("fused_render", "tests", "scripts")
             for f in walk(os.path.join(ROOT, top), (".py",))]
    by_mod = {py_module_name(f): f for f in files}
    rdeps: dict[str, set[str]] = defaultdict(set)
    for f in files:
        me = py_module_name(f)
        # A module runs its parent packages' __init__ on import.
        parts = me.split(".")
        for i in range(1, len(parts)):
            parent = ".".join(parts[:i])
            if parent in by_mod:
                rdeps[parent].add(me)
        try:
            tree = ast.parse(read(os.path.join(ROOT, f)), filename=f)
        except SyntaxError:
            continue
        pkg = me if f.endswith("__init__.py") else me.rpartition(".")[0]
        for node in module_level(tree.body):
            targets: list[str] = []
            if isinstance(node, ast.Import):
                targets = [a.name for a in node.names]
            elif isinstance(node, ast.ImportFrom):
                base = node.module or ""
                if node.level:
                    up = pkg.split(".")[: len(pkg.split(".")) - (node.level - 1)] if pkg else []
                    base = ".".join([p for p in up if p] + ([base] if base else []))
                targets = [base] + [f"{base}.{a.name}" if base else a.name for a in node.names]
            for t in targets:
                # Credit the longest prefix that is a known module.
                while t and t not in by_mod:
                    t = t.rpartition(".")[0]
                if t and t != me:
                    rdeps[t].add(me)
    return by_mod, rdeps


def is_py_test(rel: str) -> bool:
    return rel.startswith("tests/") and os.path.basename(rel).startswith("test_") and rel.endswith(".py")


def only_version_changed(path: str) -> bool:
    """True when the diff to `path` touches nothing but `__version__ = ...` lines."""
    try:
        diff = git("diff", "-U0", f"{BASE_HEAD[0]}...{BASE_HEAD[1]}", "--", path)
    except subprocess.CalledProcessError:
        return False
    body = [line for line in diff.splitlines()
            if line[:1] in "+-" and not line.startswith(("+++", "---"))]
    return bool(body) and all(re.match(r"[+-]__version__\s*=", line) for line in body)


def select_python(changed: list[str]) -> list[str] | str:
    if any(c in RUN_ALL_COMMON or c in RUN_ALL_PYTHON for c in changed):
        return "ALL"
    by_mod, rdeps = py_graph()
    file_to_mod = {f: m for m, f in by_mod.items()}
    tests = [f for f in by_mod.values() if is_py_test(f)]
    texts = {t: read(os.path.join(ROOT, t)) for t in tests}
    picked: set[str] = set()

    for c in changed:
        if c == "fused_render/__init__.py" and only_version_changed(c):
            # A release bump: only tests that read the version care.
            picked |= {t for t, text in texts.items() if "__version__" in text}
            continue
        if is_py_test(c):
            if os.path.exists(os.path.join(ROOT, c)):
                picked.add(c)
            continue
        hits: set[str] = set()
        mod = file_to_mod.get(c)
        if mod is not None:
            seen, queue = {mod}, deque([mod])
            while queue:
                for dep in rdeps.get(queue.popleft(), ()):
                    if dep not in seen:
                        seen.add(dep)
                        queue.append(dep)
            hits |= {by_mod[m] for m in seen if is_py_test(by_mod[m])}
        # Tests that read the file as text rather than importing it.
        base = os.path.basename(c)
        parent = os.path.basename(os.path.dirname(c))
        for t, text in texts.items():
            if base in text and (not parent or parent in text):
                hits.add(t)
        if c.startswith("frontend/"):
            hits |= {t for t, text in texts.items() if FRONTEND_READER.search(text)}
        if not hits and c.startswith("fused_render/") and c.endswith(".py"):
            return "ALL"
        picked |= hits
    return sorted(picked)


# ------------------------------------------------------------------- bun ----

SPEC = re.compile(r"""(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)["']([^"']+)["']""")
ALIASES = {"@shell/": "src/shell/", "@platform/": "src/platform/",
           "@apps/": "src/apps/", "@assets/": "src/assets/"}
TS_EXTS = (".ts", ".tsx", ".js", ".jsx", ".mjs")


def resolve_spec(spec: str, importer: str, known: set[str]) -> str | None:
    """Resolve an import specifier to a frontend-relative file, or None (package)."""
    spec = spec.split("?")[0]
    for alias, target in ALIASES.items():
        if spec.startswith(alias):
            base = target + spec[len(alias):]
            break
    else:
        if not spec.startswith("."):
            return None
        base = os.path.normpath(os.path.join(os.path.dirname(importer), spec))
    for cand in (base, *(base + e for e in TS_EXTS), *(base + "/index" + e for e in TS_EXTS)):
        if cand in known:
            return cand
    return None


def is_bun_test(rel: str) -> bool:
    return re.search(r"\.test\.(ts|tsx|js|jsx)$", rel) is not None


def select_bun(changed: list[str]) -> list[str] | str:
    if any(c in RUN_ALL_COMMON or c in RUN_ALL_BUN for c in changed):
        return "ALL"
    src = [os.path.relpath(os.path.join(ROOT, f), FRONTEND)
           for f in walk(os.path.join(FRONTEND, "src"), TS_EXTS)]
    known = set(src)
    rdeps: dict[str, set[str]] = defaultdict(set)
    texts: dict[str, str] = {}
    for f in src:
        text = read(os.path.join(FRONTEND, f))
        if is_bun_test(f):
            texts[f] = text
        for spec in SPEC.findall(text):
            dep = resolve_spec(spec, f, known)
            if dep and dep != f:
                rdeps[dep].add(f)

    picked: set[str] = set()
    for c in changed:
        rel = os.path.relpath(os.path.join(ROOT, c), FRONTEND) if c.startswith("frontend/") else None
        if rel and is_bun_test(rel):
            if rel in known:
                picked.add(rel)
            continue
        if rel in known:
            seen, queue = {rel}, deque([rel])
            while queue:
                for dep in rdeps.get(queue.popleft(), ()):
                    if dep not in seen:
                        seen.add(dep)
                        queue.append(dep)
            picked |= {f for f in seen if is_bun_test(f)}
        # Tests that read a file as text (source assertions, fixtures).
        base = os.path.basename(c)
        picked |= {t for t, text in texts.items() if base in text}
    return sorted(picked)


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--base", required=True, help="commit to diff against (merge-base is used)")
    ap.add_argument("--kind", choices=("python", "bun"), required=True)
    ap.add_argument("--head", default="HEAD", help="commit to diff to (default HEAD)")
    args = ap.parse_args()

    BASE_HEAD[:] = [args.base, args.head]
    changed = changed_files(args.base, args.head)
    if changed is None or len(changed) > MAX_CHANGED:
        print("ALL")
        return 0
    result = select_python(changed) if args.kind == "python" else select_bun(changed)
    if result == "ALL":
        print("ALL")
    else:
        print("\n".join(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
