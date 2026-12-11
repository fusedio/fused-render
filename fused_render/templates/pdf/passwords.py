"""runPython target for pdf/template.html: remembered PDF passwords.

One owner-only JSON file per PDF, at
`<app home>/pdf-passwords/<sha256 of the PDF's real path>.json`, holding
`{"password": ...}`. The directory is 0700 and each file 0600. The app home
comes from `../shared/appenv.py`, so a branch dev server keeps its own set.
The staged template folder is replaced on upgrade, so it cannot hold them.

Actions:
  main(action="get", file=...)              -> {"password": str | None}
  main(action="put", file=..., password=...) -> {"ok": True}
  main(action="forget", file=...)           -> {"ok": True}
"""
import hashlib
import importlib.util
import json
import os
import sys

# The fused engine execs this script without setting __file__; it puts the
# script's own directory first on sys.path, so rebuild __file__ from it.
if "__file__" not in globals():
    __file__ = os.path.join(sys.path[0], "passwords.py")

_HERE = os.path.dirname(os.path.abspath(__file__))


def _shared(name: str):
    """Load ../shared/<name>.py by path, so a same-named user module can't
    shadow it."""
    path = os.path.join(os.path.dirname(_HERE), "shared", name + ".py")
    spec = importlib.util.spec_from_file_location("_pdf_" + name, path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _appenv():
    return _shared("appenv")


def _store_dir() -> str:
    return os.path.join(_appenv().home_dir(), "pdf-passwords")


def _record_path(file: str) -> str:
    real = os.path.realpath(os.path.abspath(os.path.expanduser(file)))
    digest = hashlib.sha256(real.encode("utf-8")).hexdigest()
    return os.path.join(_store_dir(), digest + ".json")


def _get(file: str):
    try:
        with open(_record_path(file), encoding="utf-8") as f:
            pw = json.load(f).get("password")
    except (OSError, ValueError, AttributeError):
        return None
    return pw if isinstance(pw, str) else None


def _put(file: str, password: str) -> None:
    d = _store_dir()
    os.makedirs(d, mode=0o700, exist_ok=True)
    os.chmod(d, 0o700)
    path = _record_path(file)
    tmp = path + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        json.dump({"password": password}, f)
    # A reader or a scanner holding the record makes os.replace fail on
    # Windows; platutil retries there.
    _shared("platutil").replace(tmp, path)


def _forget(file: str) -> None:
    try:
        os.remove(_record_path(file))
    except FileNotFoundError:
        pass


def main(action: str = "get", file: str = "", password: str = None):
    if not file:
        return {"error": "no file"}
    try:
        if action == "get":
            return {"password": _get(file)}
        if action == "put":
            if not isinstance(password, str) or not password:
                return {"error": "no password"}
            _put(file, password)
            return {"ok": True}
        if action == "forget":
            _forget(file)
            return {"ok": True}
    except OSError as e:
        # Never echo the password; the OS error names only the path.
        return {"error": "%s failed: %s" % (action, e.strerror or type(e).__name__)}
    return {"error": "unknown action %r" % action}
