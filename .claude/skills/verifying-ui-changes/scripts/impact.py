#!/usr/bin/env python3
"""Impact map for a UI change: who else sees / shares what you are about to touch.

usage (from the repo or a worktree):
  python3 .claude/skills/verifying-ui-changes/scripts/impact.py <file|ComponentName> ...  # before a change
  python3 .claude/skills/verifying-ui-changes/scripts/impact.py --diff [<base>]            # after (default origin/main)
  --root <dir> overrides the source root (default: frontend/src of the current checkout)

Prints, in <=~40 lines:
  1. surfaces: components that render the touched code (reverse imports, nearest first)
  2. coupling: other files sharing the same storage keys / events / URL params / CSS classes /
     flags (behaviour links that imports do not show)
  3. twins: user-facing groups from ../twins.md the change falls in
  4. states: the checklist from ../states.md to handle and test
"""
import fnmatch, json, os, re, subprocess, sys
from collections import defaultdict, deque

SKILL_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))  # twins.md, states.md
EXTS = (".ts", ".tsx", ".js", ".jsx", ".mjs", ".css")
SKIP_DIRS = {"node_modules", "dist", "build", ".git", "shell-dist", "__snapshots__"}
IS_TEST = re.compile(r"\.(test|spec|render\.test)\.[jt]sx?$|/__tests__/|\.stories\.")
IMPORT_RE = re.compile(
    r"""(?:import\s[^'"]*?from\s*|import\s*\(\s*|export\s[^'"]*?from\s*|import\s+|@import\s+(?:url\()?)['"]([^'"]+)['"]""")
STR_RE = re.compile(r"""['"`]([A-Za-z][\w:.\-/]{4,60})['"`]""")
CLASS_DEF_RE = re.compile(r"\.(-?[a-z][a-z0-9]*(?:-[a-z0-9]+)+)")
# literals worth tracing: namespaced keys, event names, flags, params, data attrs, css classes
KEYISH = re.compile(r"^(?:[a-z][a-z0-9]*(?:[:._\-][a-zA-Z0-9]+)+|data-[a-z\-]+)$")
NOISE = re.compile(r"^(?:https?:|text/|application/|image/|aria-|use |@|\.|[a-z]+/[a-z]+$)|\.(?:tsx?|jsx?|css|svg|png|json|py|md|html)$")


def find_root(arg_root):
    if arg_root:
        return os.path.abspath(arg_root)
    d = os.getcwd()
    while d != "/":
        for cand in ("frontend/src", "client/src", "src"):
            p = os.path.join(d, cand)
            if os.path.isdir(p):
                return p
        d = os.path.dirname(d)
    sys.exit("impact: no frontend/src found; pass --root")


def load_aliases(root):
    aliases = {}
    proj = os.path.dirname(root)
    for name in ("tsconfig.json", "jsconfig.json"):
        p = os.path.join(proj, name)
        if not os.path.exists(p):
            continue
        txt = open(p).read()
        txt = re.sub(r"^\s*//.*$", "", txt, flags=re.M)          # line comments only
        txt = re.sub(r"^\s*/\*.*?\*/", "", txt, flags=re.S | re.M)  # leading block comments
        txt = re.sub(r",\s*([}\]])", r"\1", txt)
        try:
            paths = json.loads(txt).get("compilerOptions", {}).get("paths", {})
        except Exception:
            continue
        for k, v in paths.items():
            if v:
                aliases[k.rstrip("*").rstrip("/")] = os.path.normpath(os.path.join(proj, v[0].rstrip("*").rstrip("/")))
    return aliases


def walk(root):
    for dp, dns, fns in os.walk(root):
        dns[:] = [d for d in dns if d not in SKIP_DIRS]
        for f in fns:
            if f.endswith(EXTS):
                p = os.path.join(dp, f)
                if not IS_TEST.search(p):
                    yield p


def resolve(spec, frm, aliases):
    base = None
    if spec.startswith("."):
        base = os.path.normpath(os.path.join(os.path.dirname(frm), spec))
    else:
        for a, tgt in aliases.items():
            if spec == a or spec.startswith(a + "/"):
                base = os.path.normpath(tgt + spec[len(a):])
                break
    if not base:
        return None
    for c in [base] + [base + e for e in EXTS] + [os.path.join(base, "index" + e) for e in EXTS]:
        if os.path.isfile(c):
            return c
    return None


def build(root):
    aliases = load_aliases(root)
    files, src, deps, rdeps = list(walk(root)), {}, defaultdict(set), defaultdict(set)
    for f in files:
        try:
            src[f] = open(f, errors="ignore").read()
        except OSError:
            continue
        for spec in IMPORT_RE.findall(src[f]):
            t = resolve(spec, f, aliases)
            if t and t != f:
                deps[f].add(t)
                rdeps[t].add(f)
    return src, deps, rdeps


def locate(arg, src, root):
    p = os.path.abspath(arg)
    if os.path.isfile(p):
        return [p]
    p2 = os.path.join(root, arg)
    if os.path.isfile(p2):
        return [os.path.abspath(p2)]
    stem = [f for f in src if os.path.splitext(os.path.basename(f))[0] == arg]
    if stem:
        return stem
    pat = re.compile(r"export\s+(?:default\s+)?(?:function|const|class|let)\s+%s\b" % re.escape(arg))
    return [f for f, s in src.items() if pat.search(s)]


def diff_files(base, root):
    """Changed source files under root since the merge base with `base`: committed, staged, unstaged,
    untracked, and deleted (kept so they still select their twins). Returns (files, deleted, other)."""
    repo = subprocess.run(["git", "-C", root, "rev-parse", "--show-toplevel"], capture_output=True, text=True).stdout.strip()
    mb = subprocess.run(["git", "-C", repo, "merge-base", base, "HEAD"], capture_output=True, text=True)
    if mb.returncode:
        sys.exit(f"impact: cannot compare with {base}: {mb.stderr.strip() or 'no merge base'} (git fetch, or pass another base)")
    mb = mb.stdout.strip()
    out, deleted = set(), set()
    # -z: NUL-separated, so paths with non-ASCII characters or spaces come through unquoted.
    r = subprocess.run(["git", "-C", repo, "diff", "--name-status", "--no-renames", "-z", mb],  # merge base -> working tree
                       capture_output=True, text=True)
    if r.returncode:
        sys.exit("impact: git diff failed: " + r.stderr.strip())
    fields = r.stdout.split("\0")
    for status, path in zip(fields[0::2], fields[1::2]):
        if path:
            out.add(os.path.join(repo, path))
            if status == "D":
                deleted.add(os.path.join(repo, path))
    r = subprocess.run(["git", "-C", repo, "ls-files", "--others", "--exclude-standard", "-z"], capture_output=True, text=True)
    if r.returncode:
        sys.exit("impact: git ls-files failed: " + r.stderr.strip())
    out |= {os.path.join(repo, path) for path in r.stdout.split("\0") if path}
    def keep(f):
        return f.startswith(root) and f.endswith(EXTS) and not IS_TEST.search(f) and (f in deleted or os.path.isfile(f))
    files = sorted(f for f in out if keep(f))
    server_dir = os.path.join(repo, "fused_render") + os.sep  # server code that can change what a page shows
    other = sorted(os.path.relpath(f, repo) for f in out if f.startswith(server_dir) and f.endswith(".py"))
    # deleted in git but recreated on disk (untracked) = current text wins
    return files, {f: (repo, mb) for f in files if f in deleted and not os.path.isfile(f)}, other


def base_text(f, repo, rev):
    r = subprocess.run(["git", "-C", repo, "show", f"{rev}:{os.path.relpath(f, repo)}"], capture_output=True, text=True)
    return r.stdout if r.returncode == 0 else ""


def rel(f, root):
    return os.path.relpath(f, root)


def comp(f):
    n = os.path.splitext(os.path.basename(f))[0]
    return n if n[:1].isupper() else None


def surfaces(targets, rdeps, root, max_depth=6):
    seen, q, found = set(targets), deque((t, 0) for t in targets), []
    while q:
        f, d = q.popleft()
        if d >= max_depth:
            continue
        for r in rdeps.get(f, ()):
            if r in seen:
                continue
            seen.add(r)
            found.append((d + 1, r))
            q.append((r, d + 1))
    return found, seen


def literals(f, s):
    keys = set()
    if f.endswith(".css"):
        keys |= set(CLASS_DEF_RE.findall(s))
    else:
        for m in STR_RE.findall(s):
            if KEYISH.match(m) and not NOISE.search(m):
                keys.add(m)
        for cls in re.findall(r"className=[{\s(`'\"]*[\"'`]([^\"'`]+)", s):
            keys |= {c for c in cls.split() if "-" in c and len(c) > 5 and ":" not in c}
    return keys


def coupling(targets, src, reach, root):
    out, seen = [], set()
    css_classes = set()
    for f, s in src.items():
        if f.endswith(".css"):
            css_classes |= set(CLASS_DEF_RE.findall(s))
    for t in targets:
        for k in literals(t, src.get(t, "")):
            if k in seen:
                continue
            seen.add(k)
            is_class = "-" in k and ":" not in k and "." not in k and "_" not in k and not k.startswith("data-")
            if is_class and k not in css_classes:
                continue  # tailwind utility or dead class
            pat = re.compile(r"(?<![\w-])" + re.escape(k) + r"(?![\w-])")
            users = [f for f, s in src.items() if f not in targets and k in s and pat.search(s)]
            far = [f for f in users if f not in reach]  # not already linked by imports
            if "-" in k and ":" not in k and "." not in k:  # css class: only other components sharing it
                far = [f for f in far if not f.endswith(".css")]
            if 1 <= len(users) <= 12 and far:
                out.append((len(users), k, far))
    out.sort()
    return out


def expand_globs(text):
    parts, depth, buf = [], 0, ""
    for ch in text:  # split on , ; outside braces
        depth += ch == "{"
        depth -= ch == "}"
        if ch in ",;" and depth == 0:
            parts.append(buf); buf = ""
        else:
            buf += ch
    parts.append(buf)
    out = []
    for p in (x.strip(" `") for x in parts):
        m = re.search(r"\{([^{}]*)\}", p)
        out += [p[:m.start()] + alt.strip() + p[m.end():] for alt in m.group(1).split(",")] if m else ([p] if p else [])
    return out


def twins(files, root):
    p = os.path.join(SKILL_DIR, "twins.md")
    if not os.path.exists(p):
        return []
    groups, cur = [], None
    for line in open(p):
        if line.startswith("## "):
            cur = {"name": line[3:].strip(), "code": [], "lines": []}
            groups.append(cur)
        elif cur and line.strip().startswith("- "):
            body = line.strip()[2:]
            if body.lower().startswith("code:"):
                cur["code"] = expand_globs(body[5:])
            cur["lines"].append(body)
    rels = [rel(f, root) for f in files]
    hits = []
    for g in groups:
        if any(fnmatch.fnmatch(r, pat) or fnmatch.fnmatch(os.path.basename(r), pat) for r in rels for pat in g["code"]):
            hits.append(g)
    return hits


def main():
    a = sys.argv[1:]
    root = None
    if "--root" in a:
        i = a.index("--root"); root = a[i + 1]; del a[i:i + 2]
    root = find_root(root)
    src, deps, rdeps = build(root)
    if a and a[0] == "--diff":
        base = a[1] if len(a) > 1 else "origin/main"
        targets, deleted, server = diff_files(base, root)
        for f, (repo, rev) in deleted.items():
            src[f] = base_text(f, repo, rev)  # deleted: read it from the base so its keys/classes still couple
        server_note = ("  Name the components that show this server data and run impact.py <Component> ... too: "
                       "server changes don't show up in the import map.") if server else ""
        if not targets and server:
            sys.exit("impact: no frontend files changed, only server files (" + ", ".join(server[:5]) + ").\n" + server_note)
    else:
        server, server_note = [], ""
        targets = sorted({f for x in a for f in locate(x, src, root)})
    if not targets:
        sys.exit("impact: no frontend files changed" if a and a[0] == "--diff" else "impact: nothing matched " + " ".join(a))
    found, reach = surfaces(targets, rdeps, root)
    if server:
        print("SERVER FILES CHANGED: " + ", ".join(server[:5]) + (f" +{len(server) - 5}" if len(server) > 5 else ""))
        print(server_note)
    print("TOUCHED: " + ", ".join(rel(t, root) + ("" if os.path.isfile(t) else " (deleted)") for t in targets))

    comps = []
    for d, f in sorted(found):
        c = comp(f)
        if c and c not in comps and f.endswith((".tsx", ".jsx")):
            comps.append((d, c, rel(f, root)))
    near = [c for c in comps if c[0] <= 2][:14]
    roots = [c for c in comps if not rdeps.get(os.path.join(root, c[2]))][:6]
    print("SURFACES (rendered by): " + ("; ".join(f"{c} ({p})" for _, c, p in near) or "none (leaf or entry)"))
    if len(comps) > len(near):
        print(f"  +{len(comps) - len(near)} more up the tree" + ("; top screens: " + ", ".join(c for _, c, _ in roots) if roots else ""))

    cp = coupling(targets, src, reach, root)[:10]
    if cp:
        print("COUPLING (same key/event/class, no import link):")
        for n, k, far in cp:
            print(f"  '{k}' -> " + ", ".join(rel(f, root) for f in far[:4]) + (f" +{len(far) - 4}" if len(far) > 4 else ""))

    tw = twins(list(targets) + [f for d, f in found if d <= 2], root)
    if tw:
        print("TWINS (user sees these as one thing; change must reach all unless told):")
        for g in tw:
            print(f"  [{g['name']}] " + " | ".join(l for l in g["lines"] if not l.lower().startswith("code:")))
    sp = os.path.join(SKILL_DIR, "states.md")
    if os.path.exists(sp):
        st = [l.strip("- \n") for l in open(sp) if l.startswith("- ")]
        print("STATES to handle + test: " + "; ".join(s.split(": ")[0].split(" (")[0] for s in st))


if __name__ == "__main__":
    main()
