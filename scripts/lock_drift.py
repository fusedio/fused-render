"""Which installed packages differ from uv.lock? For latest-deps.yml's issue.

    python scripts/lock_drift.py uv.lock freeze1.txt [freeze2.txt ...]

Each freeze file is `pip list --format=freeze` from an unlocked venv. Prints a
markdown table of every package whose installed version is not one uv.lock
pins (a lock can hold several per package, one per platform fork), plus any
package the lock does not know at all (a new transitive dependency). Those
rows are the suspects when the nightly unlocked run fails and CI does not.
Stdlib only, so it runs before anything is installed.
"""
import re
import sys
import tomllib

_SKIP = {"fused-render", "pip", "setuptools", "wheel"}


def _norm(name):
    return re.sub(r"[-_.]+", "-", name).lower()


def locked_versions(lock_path):
    with open(lock_path, "rb") as f:
        lock = tomllib.load(f)
    out = {}
    for pkg in lock.get("package", []):
        if "version" in pkg:
            out.setdefault(_norm(pkg["name"]), set()).add(pkg["version"])
    return out


def installed_versions(freeze_paths):
    out = {}
    for path in freeze_paths:
        with open(path, encoding="utf-8") as f:
            for line in f:
                name, sep, version = line.strip().partition("==")
                if sep and name:
                    out.setdefault(_norm(name), set()).add(version)
    return out


def drift(locked, installed):
    """[(name, locked, installed)] for every installed package off the lock."""
    rows = []
    for name in sorted(installed):
        if name in _SKIP:
            continue
        have = installed[name]
        pinned = locked.get(name)
        if pinned is None:
            rows.append((name, "(not in lock)", ", ".join(sorted(have))))
        elif not have <= pinned:
            rows.append((name, ", ".join(sorted(pinned)), ", ".join(sorted(have))))
    return rows


def main(argv):
    if len(argv) < 3:
        print(__doc__, file=sys.stderr)
        return 2
    rows = drift(locked_versions(argv[1]), installed_versions(argv[2:]))
    if not rows:
        print("Every installed package matches uv.lock; the failure is not a version drift.")
        return 0
    print("| package | uv.lock | latest installed |")
    print("|---|---|---|")
    for name, pinned, have in rows:
        print(f"| `{name}` | {pinned} | {have} |")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
