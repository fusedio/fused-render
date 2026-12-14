"""Add this release to a platform's releases.json, the index the in-app
rollback reads (fused_render/update/rollback.py).

    python3 scripts/merge_releases_index.py <latest.json> <existing releases.json or ""> <output>

Each entry is the release's signed manifest exactly as generate_update_manifest.py
wrote it (version, url, sha256, signature: the client checks each entry's own
signature, so the index needs none), plus `epoch` (fused_render/state_epochs.py's
CURRENT at this commit), `date` (UTC) and a release-notes link. Newest first;
the newest KEEP are kept. A missing or unreadable existing index starts a new
one. Stdlib only, no package install needed.
"""
import datetime
import json
import runpy
import sys
from pathlib import Path

KEEP = 10
_ROOT = Path(__file__).resolve().parent.parent
_NOTES = "https://github.com/fusedio/fused-render/releases/tag/v{version}"


def _parts(version: str) -> tuple[int, ...]:
    return tuple(int(p) for p in version.split("."))


def main() -> None:
    manifest_path, existing_path, output = sys.argv[1:4]
    manifest = json.loads(Path(manifest_path).read_text(encoding="utf-8"))
    releases = []
    if existing_path:
        try:
            data = json.loads(Path(existing_path).read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("releases"), list):
                releases = data["releases"]
        except (OSError, ValueError):
            print("existing release index unreadable; starting a new one", file=sys.stderr)
    data = merge(manifest, releases)
    Path(output).write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")


def merge(manifest: dict, releases: list[dict]) -> dict:
    epoch = runpy.run_path(str(_ROOT / "fused_render" / "state_epochs.py"))["CURRENT"]
    entry = {
        "version": manifest["version"],
        "url": manifest["url"],
        "sha256": manifest["sha256"],
        "signature": manifest["signature"],
        "epoch": epoch,
        "date": datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%d"),
        "notes": _NOTES.format(version=manifest["version"]),
    }
    # Both callers (this CLI and scripts/release_tracks.py) pass the stored
    # rows raw: a malformed row is dropped, never fatal to a promotion.
    releases = [r for r in releases if isinstance(r, dict) and isinstance(r.get("version"), str)
                and r["version"] != entry["version"]]
    releases.append(entry)

    def key(r):
        try:
            return _parts(r["version"])
        except ValueError:
            return ()

    releases.sort(key=key, reverse=True)
    return {"schema": 1, "releases": releases[:KEEP]}


if __name__ == "__main__":
    main()
