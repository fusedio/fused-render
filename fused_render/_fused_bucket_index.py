"""Talk to the Fused server about bucket indexes; print JSON on stdout.

Run as ``[sys.executable, _fused_bucket_index.py, <op>]`` by remote_buckets.py
(the same in-interpreter spawn as _fused_canvas_previews.py), with the op's
arguments as one JSON object on STDIN. FUSED_ENV is honored the way the CLI
does it, so every call goes to the environment the caller named.

Ops:

* ``sign``     ``{"path": "s3://bucket/key"}`` -> ``{"url": <https url>}``.
  `fused.api.sign_url`: the plain URL for a public bucket, a presigned GET
  for a private one. This is the one op that runs against today's server.
* ``list``     ``{"path": "s3://bucket/prefix/", "max": n}`` ->
  ``{"entries": [{"url", "is_dir", "size", "modified"}], "truncated": bool}``.
  `fused.api.list(details=True)`: one level of a folder, listed live by the
  Fused server for the signed-in account (no paging there; at most `max`
  entries come back). `modified` is an epoch time or null.
* ``fd_root``  ``{}`` -> ``{"root": "s3://bucket/prefix/"}``: where `fd://`
  (the team's Fused storage) points for this account (`fused.api.resolve`).
* ``manifest`` ``{}`` -> ``{"indexes": [...]}``.
* ``resolve``  ``{"index_id": ..., "since": <version or null>}`` ->
  ``{"status": <http status>, "url": <signed link or null>, "version": ...}``.
  `since` null asks for the snapshot, a number for the changes after it. The
  download route answers a redirect to a short-lived signed link; the
  redirect is NOT followed here, the link is handed back.

Routes as in fusedlabs/application#8926: `GET /bucket-index/manifest` and
`GET /bucket-index/{index_id}/download?part=snapshot|changes&since=`, the
version in `X-Bucket-Index-Version`.
"""
import json
import os
import sys
from urllib.parse import quote

import fused

_env_name = os.environ.get("FUSED_ENV")
if _env_name:
    fused._env(_env_name)

from fused_render._fused_options import raise_request_timeout

raise_request_timeout()

import requests  # a fused dependency; imported after env setup like the CLI

from fused._global_api import get_api

_TIMEOUT = 30
MANIFEST_PATH = "/bucket-index/manifest"
DOWNLOAD_PATH = "/bucket-index/{index_id}/download"
VERSION_HEADER = "X-Bucket-Index-Version"


def _sign(args: dict) -> dict:
    return {"url": fused.api.sign_url(args["path"])}


def _list(args: dict) -> dict:
    cap = int(args.get("max") or 10000)
    out = fused.api.list(args["path"], details=True)
    entries = []
    for o in out[:cap]:
        when = getattr(o, "last_modified", None)
        entries.append({"url": o.url, "is_dir": bool(o.is_directory), "size": o.size,
                        "modified": when.timestamp() if when is not None else None})
    return {"entries": entries, "truncated": len(out) > cap}


def _fd_root(_args: dict) -> dict:
    resolved = get_api()._resolve("fd://")
    if isinstance(resolved, dict):  # older servers answer an object
        resolved = next((resolved[k] for k in ("path", "resolved_path", "url")
                         if resolved.get(k)), None)
    return {"root": resolved if isinstance(resolved, str) else None}


def _manifest(_args: dict) -> dict:
    api = get_api()
    r = requests.get(f"{api.base_url}{MANIFEST_PATH}", headers=api._generate_headers(),
                     timeout=_TIMEOUT)
    if r.status_code != 200:
        print(f"manifest: HTTP {r.status_code} {r.text[:300]}", file=sys.stderr)
        sys.exit(1)
    data = r.json()
    return {"indexes": data if isinstance(data, list) else data.get("indexes") or []}


def _resolve(args: dict) -> dict:
    api = get_api()
    params = {"part": "snapshot"}
    if args.get("since") is not None:
        params = {"part": "changes", "since": args["since"]}
    path = DOWNLOAD_PATH.format(index_id=quote(str(args["index_id"]), safe=""))
    r = requests.get(f"{api.base_url}{path}", params=params,
                     headers=api._generate_headers(), timeout=_TIMEOUT,
                     allow_redirects=False)
    version = r.headers.get(VERSION_HEADER)
    return {"status": r.status_code, "url": r.headers.get("Location"),
            "version": int(version) if version and version.isdigit() else None}


def main() -> None:
    ops = {"sign": _sign, "list": _list, "fd_root": _fd_root, "manifest": _manifest,
           "resolve": _resolve}
    op = ops.get(sys.argv[1] if len(sys.argv) > 1 else "")
    if op is None:
        print("unknown op", file=sys.stderr)
        sys.exit(2)
    try:
        args = json.load(sys.stdin)
    except ValueError:
        args = {}
    json.dump(op(args if isinstance(args, dict) else {}), sys.stdout)


if __name__ == "__main__":
    main()
