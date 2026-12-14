"""Publish a complete GitHub prerelease, or promote its exact bytes.

Run from the tagged checkout with python -m scripts.release_tracks. The workflow
serializes writers per channel. A versioned record is written only after all
three beta feeds advance. Never promote from the moving beta.json pointers.
"""
import base64
import hashlib
import json
import os
import re
import subprocess
from pathlib import Path

from fused_render import __version__
from fused_render.update import common
from scripts.merge_releases_index import merge

PLATFORMS = {
    "fused-render-macos": ("fused-render-dmgs", ".dmg"),
    "fused-render-macos-x86_64": ("fused-render-dmgs", "-x86_64.dmg"),
    "fused-render-linux": ("fused-render-linux", "-x86_64.AppImage"),
}


def validate_tag(tag, version, commit, beta_commit):
    if (not re.fullmatch(r"[0-9]+\.[0-9]+\.[0-9]+", version)
            or tag not in (f"v{version}", f"stable-v{version}") or commit != beta_commit):
        raise ValueError("release tag, beta commit and package version must agree")


def digest(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def inspect_assets(folder, version, cdn):
    manifests = {}
    files = {}
    for prefix, (directory, suffix) in PLATFORMS.items():
        name = f"FusedRender-{version}{suffix}"
        key = f"{directory}/{name}"
        manifest = json.loads((folder / f"{prefix}.json").read_text())
        if (manifest["schema"] != 1 or manifest["version"] != version
                or manifest["url"] != f"{cdn}/{key}" or manifest["sha256"] != digest(folder / name)):
            raise ValueError(f"{prefix} does not match its signed installer")
        common.verify_signature(version, manifest["sha256"], manifest["signature"])
        manifests[prefix] = manifest
        files[key] = manifest["sha256"]
        pkg = (folder / name).with_suffix(".pkg")
        if suffix.endswith(".dmg") and pkg.exists():
            files[f"{directory}/{pkg.name}"] = digest(pkg)

    wheel, = folder.glob("*.whl")
    if not re.fullmatch(rf"fused_render-{re.escape(version)}-[\w.-]+\.whl", wheel.name):
        raise ValueError("invalid wheel filename")
    files[f"fused-render-wheels/{wheel.name}"] = digest(wheel)
    return manifests, files, wheel


def read_json(bucket, key, *, optional=False):
    try:
        data = bucket.Object(key).get()["Body"].read()
    except bucket.meta.client.exceptions.NoSuchKey:
        if optional:
            return None
        raise
    return json.loads(data)


def write_json(bucket, key, value):
    bucket.put_object(Key=key, Body=json.dumps(value).encode(), ContentType="application/json",
                      CacheControl="no-cache")


def publish(bucket, folder, version, commit, cdn, *, stable):
    manifests, files, wheel = inspect_assets(folder, version, cdn)
    record_key = f"fused-render-macos/builds/{version}.json"
    record = {"commit": commit, "files": files, "manifests": manifests}
    previous = read_json(bucket, record_key, optional=True)
    if (stable or previous is not None) and previous != record:
        raise ValueError("missing completed beta or its assets have changed")

    # Preflight every platform before modifying any feed. A retry can finish
    # a partial publication, but cannot replace an existing version.
    feed = "latest.json" if stable else "beta.json"
    indexes = {}
    for prefix, manifest in manifests.items():
        current = read_json(bucket, f"{prefix}/{feed}", optional=not stable)
        if current is not None and (common.is_newer(current["version"], version)
                                    or current["version"] == version and current != manifest):
            raise ValueError(f"refusing to regress or replace {prefix}/{feed}")
        if stable:
            index = read_json(bucket, f"{prefix}/releases.json", optional=True)
            indexes[prefix] = merge(manifest, index["releases"] if index is not None else [])
    if stable:
        page = read_json(bucket, "latest.json")
        if common.is_newer(page["version"], version):
            raise ValueError("download page already has a newer stable release")

    for key, sha in files.items():
        checksum = base64.b64encode(bytes.fromhex(sha)).decode()
        if not stable:
            # An interrupted beta may have uploaded some files already.
            with (folder / Path(key).name).open("rb") as stream:
                try:
                    bucket.put_object(Key=key, Body=stream, ChecksumSHA256=checksum, IfNoneMatch="*")
                    continue
                except bucket.meta.client.exceptions.ClientError as exc:
                    if exc.response["Error"]["Code"] != "PreconditionFailed":
                        raise
        stored = bucket.meta.client.head_object(Bucket=bucket.name, Key=key, ChecksumMode="ENABLED")
        if stored.get("ChecksumSHA256") != checksum:
            raise ValueError(f"unexpected bytes at {key}")

    for prefix, manifest in manifests.items():
        if stable:
            write_json(bucket, f"{prefix}/releases.json", indexes[prefix])
        write_json(bucket, f"{prefix}/{feed}", manifest)
    if not stable:
        write_json(bucket, record_key, record)
        return {}

    pkg = f"fused-render-dmgs/FusedRender-{version}.pkg"
    if pkg in files:
        bucket.Object("fused-render-dmgs/FusedRender-Installer.pkg").copy_from(
            CopySource={"Bucket": bucket.name, "Key": pkg}, MetadataDirective="REPLACE",
            CacheControl="no-cache", ContentType="application/octet-stream")
    mac = manifests["fused-render-macos"]
    return {"VERSION": version, "DMG_URL": mac["url"], "DMG_SHA256": mac["sha256"],
            "PKG_URL": f"{cdn}/{pkg}" if pkg in files else "",
            "WHL_URL": f"{cdn}/fused-render-wheels/{wheel.name}",
            "LINUX_URL": manifests["fused-render-linux"]["url"]}


def main():
    import boto3

    tag = os.environ["RELEASE_TAG"]
    beta = f"v{__version__}"
    commit = subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip()
    source = subprocess.check_output(["git", "rev-parse", f"refs/tags/{beta}^{{commit}}"], text=True).strip()
    validate_tag(tag, __version__, commit, source)
    folder = Path("release-assets")
    subprocess.run(["gh", "release", "download", beta, "--dir", str(folder)], check=True)
    bucket = boto3.resource("s3").Bucket(os.environ["S3_BUCKET"])
    output = publish(bucket, folder, __version__, commit, "https://" + os.environ["CDN_DOMAIN"],
                     stable=tag.startswith("stable-"))
    with open(os.environ["GITHUB_OUTPUT"], "a") as stream:
        for key, value in output.items():
            print(f"{key}={value}", file=stream)


if __name__ == "__main__":
    main()
