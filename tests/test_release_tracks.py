"""Run the real publisher against signed local files and an in-memory bucket."""
import base64
import hashlib
import io
import json
from types import SimpleNamespace

import pytest

from scripts import release_tracks as tracks


class Bucket:
    name = "test"

    class Collision(Exception):
        response = {"Error": {"Code": "PreconditionFailed"}}

    def __init__(self):
        self.data = {}
        self.meta = SimpleNamespace(client=self)
        self.exceptions = SimpleNamespace(NoSuchKey=KeyError, ClientError=self.Collision)

    def Object(self, key):
        def copy_from(CopySource, **kwargs):
            self.data[key] = self.data[CopySource["Key"]]

        return SimpleNamespace(get=lambda: {"Body": io.BytesIO(self.data[key])}, copy_from=copy_from)

    def put_object(self, Key, Body, **kwargs):
        if "IfNoneMatch" in kwargs and Key in self.data:
            raise self.Collision()
        self.data[Key] = Body if isinstance(Body, bytes) else Body.read()

    def head_object(self, *, Bucket, Key, ChecksumMode):
        return {"ChecksumSHA256": base64.b64encode(hashlib.sha256(self.data[Key]).digest()).decode()}


@pytest.fixture
def bucket():
    store = Bucket()
    for prefix in tracks.PLATFORMS:
        tracks.write_json(store, f"{prefix}/latest.json", {"version": "0.9.9"})
        tracks.write_json(store, f"{prefix}/releases.json", {"releases": [{"version": "0.9.9"}]})
    tracks.write_json(store, "latest.json", {"version": "0.9.9"})
    return store


@pytest.fixture
def release(tmp_path, monkeypatch, bucket):
    ed = pytest.importorskip("cryptography.hazmat.primitives.asymmetric.ed25519")
    key = ed.Ed25519PrivateKey.generate()
    verify = tracks.common.verify_signature
    monkeypatch.setattr(tracks.common, "verify_signature", lambda *args: verify(
        *args, public_key=key.public_key().public_bytes_raw()))

    def run(version, *, stable=False, commit="abc"):
        folder = tmp_path / version
        if not folder.exists():
            folder.mkdir()
            for prefix, (directory, suffix) in tracks.PLATFORMS.items():
                name = f"FusedRender-{version}{suffix}"
                (folder / name).write_bytes(name.encode())
                sha = tracks.digest(folder / name)
                signature = key.sign(f"fused-render-update\n{version}\n{sha}\n".encode())
                (folder / f"{prefix}.json").write_text(json.dumps({
                    "schema": 1, "version": version, "url": f"https://cdn/{directory}/{name}",
                    "sha256": sha, "signature": base64.b64encode(signature).decode()}))
            (folder / f"FusedRender-{version}.pkg").write_bytes(version.encode())
            (folder / f"fused_render-{version}-py3-none-any.whl").write_bytes(b"wheel")
        return tracks.publish(bucket, folder, version, commit, "https://cdn", stable=stable)

    return run


def test_promote_older_beta_and_skip_bad_build(bucket, release):
    stable_before = bucket.data.copy()
    assert release("0.9.10") == {}
    release("0.9.10")  # retry with byte-identical uploads
    release("0.9.11")
    assert stable_before.items() <= bucket.data.items()
    alias = "fused-render-dmgs/FusedRender-Installer.pkg"
    assert alias not in bucket.data
    output = release("0.9.10", stable=True)
    assert output["VERSION"] == "0.9.10"
    assert output["WHL_URL"].endswith("fused_render-0.9.10-py3-none-any.whl")
    assert bucket.data[alias] == b"0.9.10"
    for prefix in tracks.PLATFORMS:
        assert tracks.read_json(bucket, f"{prefix}/latest.json")["version"] == "0.9.10"
        assert tracks.read_json(bucket, f"{prefix}/beta.json")["version"] == "0.9.11"
    release("0.9.12")
    release("0.9.12", stable=True)
    release("0.9.12", stable=True)
    for prefix in tracks.PLATFORMS:
        index = tracks.read_json(bucket, f"{prefix}/releases.json")
        assert [r["version"] for r in index["releases"]] == ["0.9.12", "0.9.10", "0.9.9"]
    with pytest.raises(ValueError, match="regress"):
        release("0.9.11", stable=True)


@pytest.mark.parametrize("fault", ["missing", "commit", "corrupt", "stored", "wheel", "no-beta", "newer"])
def test_failed_promotion_leaves_every_feed_untouched(tmp_path, bucket, release, fault):
    version = "0.9.10"
    if fault != "no-beta":
        release(version)
    if fault == "missing":
        (tmp_path / version / "fused-render-linux.json").unlink()
    if fault == "corrupt":
        (tmp_path / version / "FusedRender-0.9.10-x86_64.dmg").write_bytes(b"changed")
    if fault == "stored":
        bucket.data["fused-render-linux/FusedRender-0.9.10-x86_64.AppImage"] = b"changed"
    if fault == "wheel":
        next((tmp_path / version).glob("*.whl")).write_bytes(b"changed")
    if fault == "newer":
        tracks.write_json(bucket, "fused-render-linux/latest.json", {"version": "0.10.0"})
    before = bucket.data.copy()
    with pytest.raises((ValueError, FileNotFoundError)):
        release(version, stable=True, commit="def" if fault == "commit" else "abc")
    assert before == bucket.data


def test_promotion_requires_matching_tag_version_and_commit():
    tracks.validate_tag("stable-v0.9.10", "0.9.10", "abc", "abc")
    for tag, commit in [("stable-v0.9.11", "abc"), ("stable-v0.9.10", "def"), ("stable-0.9.10", "abc")]:
        with pytest.raises(ValueError):
            tracks.validate_tag(tag, "0.9.10", commit, "abc")


def test_merge_drops_malformed_rows_instead_of_failing():
    from scripts.merge_releases_index import merge

    manifest = {"version": "1.2.0", "url": "u", "sha256": "s", "signature": "g"}
    rows = [{}, "junk", {"version": 3}, {"version": "1.1.0", "url": "old"}]
    assert [r["version"] for r in merge(manifest, rows)["releases"]] == ["1.2.0", "1.1.0"]
