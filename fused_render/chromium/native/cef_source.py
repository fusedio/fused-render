"""Where native/build.sh fetches the CEF binary distribution for one arch,
and the checksum it must match (D1761). Stdlib only: build.sh and
scripts/build_dmg.sh run it with the system python3, before any venv.

    python3 cef_source.py <manifest.json> <arch>
    -> "<dist name> <url> <sha1|sha256> <hex digest>"; exit 2 when the
       manifest pins nothing for that arch (that arch ships no engine).

Two ways a manifest pins an arch:

* ``cef_download[arch] = {"url": "https://…", "sha256": "<64 hex>"}``: a
  named tarball (today a third-party build with the proprietary codecs,
  D1761), checked by SHA-256;
* else ``cef_sha1[arch]``: the official CEF CDN (cef-builds.spotifycdn.com),
  its URL derived from ``cef_version``, checked by the SHA-1 the CDN
  publishes beside the tarball.
"""
from __future__ import annotations

import json
import re
import sys
import urllib.parse

CDN = "https://cef-builds.spotifycdn.com/"
PLATFORMS = {"arm64": "macosarm64", "x86_64": "macosx64"}
_HEX = {"sha1": re.compile(r"^[0-9a-f]{40}$"), "sha256": re.compile(r"^[0-9a-f]{64}$")}


class Unpinned(Exception):
    """The manifest pins no CEF for this arch."""


def dist_name(cef_version: str, arch: str) -> str:
    return f"cef_binary_{cef_version}_{PLATFORMS[arch]}_minimal"


def source(manifest: dict, arch: str) -> tuple[str, str, str, str]:
    """(dist name, url, algorithm, digest) for ``arch``. Raises `Unpinned`
    when nothing is pinned, ValueError for a malformed pin (an http URL, a
    digest that is not lowercase hex of the right length)."""
    if arch not in PLATFORMS:
        raise ValueError(f"unknown arch {arch!r}")
    dist = dist_name(str(manifest["cef_version"]), arch)
    pin = (manifest.get("cef_download") or {}).get(arch)
    if pin:
        url, digest = str(pin.get("url") or ""), str(pin.get("sha256") or "")
        if not url.startswith("https://"):
            raise ValueError(f"cef_download.{arch}.url must be an https URL")
        if not _HEX["sha256"].match(digest):
            raise ValueError(f"cef_download.{arch}.sha256 must be 64 lowercase hex characters")
        return dist, url, "sha256", digest
    digest = str((manifest.get("cef_sha1") or {}).get(arch) or "")
    if not digest:
        raise Unpinned(arch)
    if not _HEX["sha1"].match(digest):
        raise ValueError(f"cef_sha1.{arch} must be 40 lowercase hex characters")
    # `+` in the version is %2B in the CDN's URL.
    return dist, CDN + urllib.parse.quote(dist + ".tar.bz2"), "sha1", digest


def main(argv: list[str]) -> int:
    with open(argv[1], encoding="utf-8") as f:
        manifest = json.load(f)
    try:
        print(*source(manifest, argv[2]))
    except Unpinned:
        return 2
    except (KeyError, ValueError) as e:
        print(f"FATAL: manifest.json: {e}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
