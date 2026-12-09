"""The CODE the fused-render-index skill hands out, checked rather than read.

The Python reader (``skills/fused-render-index/reader.py``) is copy-paste code:
whatever it gets wrong propagates into every app that follows the skill, and
prose review cannot catch a path that resolves to a directory which does not
exist. So the file is run — its store resolution is checked against the env the
server actually exports, and ``connect()`` is pointed at the store shapes that
made it raise.
"""
import os
from pathlib import Path

import pytest

_SKILL_DIR = Path(__file__).resolve().parents[1] / "skills" / "fused-render-index"


def _reader():
    """Exec the skill's reader.py and return its namespace."""
    code = (_SKILL_DIR / "reader.py").read_text(encoding="utf-8")
    namespace = {}
    exec(compile(code, str(_SKILL_DIR / "reader.py"), "exec"), namespace)  # noqa: S102
    return namespace


# ------------------------------------------------------------- branch scoping

# The refs whose stores a hand-rolled resolution used to miss: this very branch
# (truncated to _MAX_LEN), a default branch (baseline — no branches/ nesting at
# all), mixed case, and a ref whose 12-char cut lands on a separator.
_REFS = ["", "main", "MAIN", "worktree-fused-index-api", "feature/AB-123_fix",
         "abcdefghijk-more", "///"]


@pytest.mark.parametrize("ref", _REFS)
def test_store_dir_resolves_where_the_server_actually_wrote(ref, tmp_path,
                                                            monkeypatch):
    """The server exports FUSED_RENDER_HOME_DIR already branch-resolved, so
    taking it verbatim lands on the store for every ref — including a branch
    build whose ref is baked in and never reaches the environment at all."""
    from fused_render._branch import branch_dir

    home = branch_dir(str(tmp_path), ref)
    monkeypatch.setenv("FUSED_RENDER_HOME_DIR", home)
    monkeypatch.delenv("FUSED_RENDER_BRANCH", raising=False)
    assert _reader()["store_dir"]() == os.path.join(home, "index"), ref


def test_store_dir_never_re_derives_the_branch_nesting_itself(tmp_path,
                                                              monkeypatch):
    """FUSED_RENDER_HOME_DIR is the OUTPUT of the branch resolution, not its
    input: appending `branches/<ref>` to it would answer
    `branches/<ref>/branches/<ref>` on any worktree build (SPEC PY-15, D166)."""
    monkeypatch.setenv("FUSED_RENDER_HOME_DIR",
                       os.path.join(str(tmp_path), "branches", "some-branch"))
    monkeypatch.setenv("FUSED_RENDER_BRANCH", "some-branch")
    assert _reader()["store_dir"]() == os.path.join(
        str(tmp_path), "branches", "some-branch", "index")


def test_with_no_server_around_store_dir_is_the_unbranched_baseline(tmp_path,
                                                                    monkeypatch):
    """Nothing exported HOME_DIR, so there is no branch-resolved answer to
    honor — and guessing one from FUSED_RENDER_BRANCH is the drift this
    resolution exists to avoid. The baseline is the honest fallback."""
    monkeypatch.delenv("FUSED_RENDER_HOME_DIR", raising=False)
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path))
    monkeypatch.setenv("FUSED_RENDER_BRANCH", "some-branch")
    assert _reader()["store_dir"]() == os.path.join(str(tmp_path), "index")


def test_an_explicit_location_wins_over_the_env(tmp_path, monkeypatch):
    # The skill tells authors to pass the `location` /api/index/stats reports;
    # that path is the store dir itself, not a home to resolve again.
    monkeypatch.setenv("FUSED_RENDER_BRANCH", "some-branch")
    assert _reader()["store_dir"](str(tmp_path)) == str(tmp_path)


# ---------------------------------------------------------- the empty store

pytest.importorskip("duckdb")


def _store(tmp_path, manifest, dirs=True, files=()):
    import json

    d = tmp_path / "index"
    (d / "files").mkdir(parents=True)
    (d / "partitions.json").write_text(json.dumps(manifest))
    if dirs or files:
        import duckdb

        con = duckdb.connect()
        for name in files:
            con.execute(
                f"COPY (SELECT '/a/b.txt' path, 3 size) TO '{d / 'files' / name}'")
        if dirs:
            con.execute(f"COPY (SELECT '/a' dir, 1 n_files) TO '{d / 'dirs.parquet'}'")
    return str(d)


def test_a_manifest_naming_zero_partitions_is_no_index_not_a_traceback(tmp_path):
    # store.py defaults a manifest to {"rows": 0, "partitions": []} and reads it
    # back defensively, so this is a real store shape — and read_parquet([])
    # raises InvalidInputException on it.
    location = _store(tmp_path, {"rows": 0, "partitions": [], "updated": None})
    assert _reader()["connect"](location) == (None, None)


def test_a_store_with_no_dirs_parquet_is_no_index_not_a_traceback(tmp_path):
    # git_repos._repos checks os.path.exists(cfg.dirs_parquet) separately from
    # read_manifest for exactly this state; read_parquet raises IOException.
    location = _store(tmp_path, {"rows": 1, "partitions": [{"file": "p0.parquet"}],
                                 "updated": 1}, dirs=False, files=["p0.parquet"])
    assert _reader()["connect"](location) == (None, None)


def test_a_missing_store_is_no_index(tmp_path):
    assert _reader()["connect"](str(tmp_path / "nope")) == (None, None)


def test_a_populated_store_still_reads_both_views(tmp_path):
    # The regression guard on the two returns above: they must not swallow a
    # store that IS there.
    location = _store(tmp_path, {"rows": 1, "partitions": [{"file": "p0.parquet"}],
                                 "updated": 1}, files=["p0.parquet"])
    con, manifest = _reader()["connect"](location)
    assert manifest["updated"] == 1
    assert con.execute("SELECT count(*) FROM files").fetchone()[0] == 1
    assert con.execute("SELECT count(*) FROM dirs").fetchone()[0] == 1
