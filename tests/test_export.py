"""Tests for the export logic (fused_render/export.py), served via POST /api/export."""
import contextlib
import json
import os
import posixpath
import re
import shutil
import tempfile
from pathlib import Path

import pytest
from hypothesis import example, given, strategies as st

from fused_render.export import (
    _RESERVED_NAMES,
    ExportError,
    _dynamic_call_count,
    _literal_paths,
    _reject_unsafe_rel,
    _route_name,
    _slugify,
    export_page,
    plan_export,
)


def _write(tmp_path, name, content):
    p = tmp_path / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(content, encoding="utf-8")
    return p


def test_plan_collects_runpython_and_assets(tmp_path):
    html = """<!DOCTYPE html><html><head></head><body><script>
      fused.runPython("./sine.py", {n: "10"});
      const u = fused.rawUrl("./logo.png");
      const t = await fused.readFile('./notes.txt');
    </script></body></html>"""
    _write(tmp_path, "page.html", html)
    _write(tmp_path, "sine.py", "def main(n=1):\n    return {'n': n}\n")
    _write(tmp_path, "logo.png", "PNG")
    _write(tmp_path, "notes.txt", "hello")

    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert [(e.path, e.name, e.file) for e in plan.entrypoints] == [
        ("./sine.py", "sine", "files/sine.py")
    ]
    assert {a.name for a in plan.assets} == {"logo.png", "notes.txt"}
    # A literal rawUrl/readFile target is exposed via rawUrl/readFile — source "reference".
    assert {a.source for a in plan.assets} == {"reference"}


def test_asset_source_reflects_how_the_file_entered_the_bundle(tmp_path):
    # Three provenances land as three distinct `source` values so the Deploy modal's
    # list can say whether the page is known to fetch a file via rawUrl/readFile.
    html = (
        _manifest_block('{"include": ["data/*.geojson"]}')
        + "<script>fused.rawUrl('./logo.png'); const u = fused.rawUrl('data/' + n);</script>"
    )
    _write(tmp_path, "logo.png", "PNG")
    _write(tmp_path, "data/a.geojson", "{}")
    _write(tmp_path, "extra.csv", "a,b\n1,2\n")
    plan = plan_export(html, str(tmp_path), include=["extra.csv"])
    assert not plan.errors
    by_name = {a.name: a.source for a in plan.assets}
    assert by_name == {
        "logo.png": "reference",  # literal fused.rawUrl() target
        "data/a.geojson": "manifest",  # declared in the page's fused-bundle manifest
        "extra.csv": "include",  # added out-of-band via the caller's include
    }


def test_literal_reference_wins_source_over_manifest_and_include(tmp_path):
    # A file reachable more than one way is attributed to the strongest claim
    # (reference > manifest > include) and bundled once.
    html = (
        _manifest_block('{"include": ["logo.png"]}')
        + "<script>fused.rawUrl('./logo.png');</script>"
    )
    _write(tmp_path, "logo.png", "PNG")
    plan = plan_export(html, str(tmp_path), include=["logo.png"])
    assert not plan.errors
    assert [(a.name, a.source) for a in plan.assets] == [("logo.png", "reference")]


def test_dynamic_path_is_an_error(tmp_path):
    html = "<script>const p = './x.py'; fused.runPython(p, {});</script>"
    plan = plan_export(html, str(tmp_path))
    assert any("non-literal" in e for e in plan.errors)


def test_dynamic_asset_path_is_a_warning_not_an_error(tmp_path):
    # A computed rawUrl/readFile path can't be resolved, but the user can bundle
    # its target via include — so it warns rather than blocking the deploy.
    html = "<script>const z = 2; fused.rawUrl(`./tiles/${z}.png`); fused.readFile(u);</script>"
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert any("computed path" in w for w in plan.warnings)


def test_manifest_backing_suppresses_computed_path_warning(tmp_path):
    # When the page's own bundle manifest contributes files, the computed-path nag is
    # suppressed — those files show as "bundle" (manifest) assets in the Deploy list, which
    # is the reproducible way to back the computed call, so the warning would be redundant.
    html = (
        _manifest_block('{"include": ["tiles/*.png"]}')
        + "<script>const z = 2; fused.rawUrl('tiles/' + z + '.png');</script>"
    )
    _write(tmp_path, "tiles/0.png", "PNG")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert not any("computed path" in w for w in plan.warnings)
    assert [(a.name, a.source) for a in plan.assets] == [("tiles/0.png", "manifest")]


def test_manifest_with_no_matching_files_still_warns(tmp_path):
    # A manifest whose globs match nothing bundles no backing file, so there is still
    # nothing for the hosted _asset route to resolve the computed key against — the
    # computed-path warning must still fire (alongside the zero-match glob warning).
    html = (
        _manifest_block('{"include": ["tiles/*.png"]}')
        + "<script>const z = 2; fused.rawUrl('tiles/' + z + '.png');</script>"
    )
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert any("computed path" in w for w in plan.warnings)


def test_manual_include_does_not_suppress_computed_path_warning(tmp_path):
    # A per-deployment include ("Add all in folder") is not checked in with the page, so a
    # fresh export without it would still 404 — it must NOT suppress the warning (only the
    # page's own manifest does).
    html = "<script>const z = 2; fused.rawUrl('tiles/' + z + '.png');</script>"
    _write(tmp_path, "tiles/0.png", "PNG")
    plan = plan_export(html, str(tmp_path), include=["tiles/0.png"])
    assert not plan.errors
    assert any("computed path" in w for w in plan.warnings)
    assert [(a.name, a.source) for a in plan.assets] == [("tiles/0.png", "include")]


def test_manifest_file_that_is_also_a_literal_leaves_no_bundle_row_and_warns(tmp_path):
    # Suppression keys on a SURVIVING `manifest` asset, not the raw manifest globs. When the
    # only manifest match is also a literal rawUrl target, dedup attributes it to `reference`
    # (literal wins), so no "bundle" row remains — the computed call still has no visible
    # backing, so the warning must still fire (Bugbot #192).
    html = (
        _manifest_block('{"include": ["data/a.json"]}')
        + "<script>fused.rawUrl('data/a.json'); const u = fused.rawUrl('data/' + n);</script>"
    )
    _write(tmp_path, "data/a.json", "1")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert [(a.name, a.source) for a in plan.assets] == [("data/a.json", "reference")]
    assert not any(a.source == "manifest" for a in plan.assets)
    assert any("computed path" in w for w in plan.warnings)


def test_excluding_the_manifest_file_reinstates_the_computed_path_warning(tmp_path):
    # A manifest file dropped by `exclude` leaves no "bundle" row, so the suppression
    # justification no longer holds and the warning must fire again (Bugbot #192).
    html = (
        _manifest_block('{"include": ["tiles/*.png"]}')
        + "<script>const z = 2; fused.rawUrl('tiles/' + z + '.png');</script>"
    )
    _write(tmp_path, "tiles/0.png", "PNG")
    # Without the exclude the warning is suppressed; excluding the sole backing file brings it back.
    assert not any("computed path" in w for w in plan_export(html, str(tmp_path)).warnings)
    plan = plan_export(html, str(tmp_path), exclude=["tiles/0.png"])
    assert not plan.errors
    assert not any(a.source == "manifest" for a in plan.assets)
    assert any("computed path" in w for w in plan.warnings)


def test_include_bundles_an_unreferenced_file(tmp_path):
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "def main():\n    return 1\n")
    _write(tmp_path, "data/points.csv", "a,b\n1,2\n")
    plan = plan_export(html, str(tmp_path), include=["data/points.csv"])
    assert not plan.errors
    assert [(a.path, a.name, a.file) for a in plan.assets] == [
        ("data/points.csv", "data/points.csv", "files/data/points.csv")
    ]


def test_include_missing_or_unsafe_file_is_an_error(tmp_path):
    plan = plan_export("<html></html>", str(tmp_path), include=["nope.csv", "/etc/passwd"])
    assert any("not found" in e for e in plan.errors)
    assert any("absolute" in e for e in plan.errors)


_PAGE_FILES = (".dot", "a.txt", "d/.h", "d/b.txt", "d/f.py", "e.py")
_SPELLED = st.tuples(
    st.sampled_from(["", "./", "d/../", "../"]),
    st.sampled_from([*_PAGE_FILES, "link.txt", "dl/s.txt", "nope.txt"]),
).map("".join)


def _in_page(path):
    return path is not None and posixpath.normpath(path) in _PAGE_FILES


@example(calls=[("runPython", "", "./e.py")], include=["e.py"])
@example(calls=[("rawUrl", " ", "./.dot"), ("readFile", "", ".dot")], include=[])
@given(
    calls=st.lists(
        st.tuples(
            st.sampled_from(["runPython", "rawUrl", "readFile", "writeFile", "stat"]),
            st.text(" \t\n", max_size=2),
            st.none() | _SPELLED,
        ),
        max_size=6,
    ),
    include=st.lists(_SPELLED, max_size=3),
)
def test_plan_bundles_each_literal_once_as_its_own_file_inside_the_page(calls, include):
    with tempfile.TemporaryDirectory() as tmp:
        page = Path(os.path.realpath(tmp)) / "page"
        for rel in (*_PAGE_FILES, "../outside/s.txt"):
            _write(page, rel, "x = 1\n")
        with contextlib.suppress(OSError, NotImplementedError):
            os.symlink(page.parent / "outside" / "s.txt", page / "link.txt")
            os.symlink(page.parent / "outside", page / "dl")

        def scan(spaced):
            html = ";".join(
                f"fused.{m}{w * spaced}({'p' if t is None else repr(t)}, {{}})" for m, w, t in calls
            )
            return plan_export(html, str(page), include=include)

        plan = scan(True)
        assert plan == scan(False)
    run = {t for m, _, t in calls if m == "runPython"}
    literal = {t for m, _, t in calls if m in ("rawUrl", "readFile")}
    for wanted, planned, added in ((run, plan.entrypoints, set()), (literal, plan.assets, set(include))):
        for t in wanted - {None}:
            assert [x.path for x in planned].count(t) == _in_page(t)
            assert _in_page(t) or any(repr(t) in e for e in plan.errors)
        assert {x.path for x in planned} <= wanted | added
    for a in plan.assets:
        assert a.name == posixpath.normpath(a.path) and _in_page(a.name)
        assert a.file == f"files/{a.name}"
    extra = [a.name for a in plan.assets if a.path not in literal]
    claimed = {a.name for a in plan.assets if a.path in literal}
    claimed |= {posixpath.normpath(e.path) for e in plan.entrypoints}
    assert len(set(extra)) == len(extra) and not claimed & set(extra)
    blocked = [
        m in ("writeFile", "stat") or (t is not None or m == "runPython") and not _in_page(t)
        for m, _, t in calls
    ]
    assert bool(plan.errors) == (any(blocked) or not all(map(_in_page, include)))


def test_exclude_drops_asset_and_warns_when_referenced(tmp_path):
    html = "<script>fused.rawUrl('./logo.png'); fused.rawUrl('./keep.png');</script>"
    _write(tmp_path, "logo.png", "PNG")
    _write(tmp_path, "keep.png", "PNG")
    plan = plan_export(html, str(tmp_path), exclude=["./logo.png"])
    assert not plan.errors
    assert [a.name for a in plan.assets] == ["keep.png"]
    assert any("logo.png" in w for w in plan.warnings)


def test_exclude_drops_entrypoint_and_warns(tmp_path):
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "def main():\n    return 1\n")
    plan = plan_export(html, str(tmp_path), exclude=["./sine.py"])
    assert plan.entrypoints == []
    assert any("sine.py" in w and "runPython" in w for w in plan.warnings)


def test_exclude_drops_manual_include_silently(tmp_path):
    _write(tmp_path, "data.csv", "a,b\n1,2\n")
    plan = plan_export(
        "<html></html>", str(tmp_path), include=["data.csv"], exclude=["data.csv"]
    )
    assert not plan.errors
    assert plan.assets == []
    assert plan.warnings == []  # dropping an unreferenced include is not warned


def test_unsupported_api_is_an_error(tmp_path):
    html = "<script>fused.writeFile('./x.txt', 'hi'); fused.stat('./y');</script>"
    plan = plan_export(html, str(tmp_path))
    assert sum("not supported on a hosted page" in e for e in plan.errors) == 2


def test_missing_target_is_an_error(tmp_path):
    html = "<script>fused.runPython('./missing.py', {});</script>"
    plan = plan_export(html, str(tmp_path))
    assert any("not found" in e for e in plan.errors)


def test_absolute_and_escaping_paths_rejected(tmp_path):
    html = "<script>fused.rawUrl('/etc/passwd'); fused.runPython('../secret.py', {});</script>"
    plan = plan_export(html, str(tmp_path))
    assert any("absolute" in e for e in plan.errors)
    assert any("escapes" in e for e in plan.errors)


@given(
    stem=st.tuples(
        st.sampled_from(["", "_", "-"]),
        st.sampled_from(sorted(_RESERVED_NAMES)) | st.text(st.characters(exclude_characters="/.\\"), min_size=1),
        st.sampled_from(["", "_", "!"]),
    ).map("".join),
    taken=st.sets(st.sampled_from(["run", "run-2", "shell", "run-shell", "data", "run-data"])),
)
def test_route_name_is_a_fresh_slug_that_is_never_reserved(stem, taken):
    after = set(taken)
    name = _route_name(f"./sub/{stem}.py", after)
    slug = _slugify(stem) or "run"
    reserved = {_slugify(n) for n in _RESERVED_NAMES}
    assert re.fullmatch(r"[a-z0-9-]+", name) and name not in taken | reserved
    assert after == taken | {name}
    assert slug not in reserved or f"run-{slug}" in taken or name == f"run-{slug}"


def test_duplicate_stems_get_distinct_names(tmp_path):
    html = "<script>fused.runPython('./a/run.py',{}); fused.runPython('./b/run.py',{});</script>"
    _write(tmp_path, "a/run.py", "def main():\n    return 1\n")
    _write(tmp_path, "b/run.py", "def main():\n    return 2\n")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    names = [e.name for e in plan.entrypoints]
    assert names == ["run", "run-2"]


def test_export_page_writes_bundle(tmp_path):
    html = """<html><head></head><body><script>
      fused.runPython("./sine.py", {n: "10"});
      fused.rawUrl("./data/logo.png");
    </script></body></html>"""
    _write(tmp_path, "src/page.html", html)
    _write(tmp_path, "src/sine.py", "def main(n=1):\n    return {'n': n}\n")
    _write(tmp_path, "src/data/logo.png", "PNG")

    out = tmp_path / "bundle"
    plan = export_page(str(tmp_path / "src" / "page.html"), str(out))
    assert not plan.errors

    # v2: one payload dir mirroring the page's folder; no code/ /assets/ category dirs.
    assert (out / "files" / "page.html").is_file()
    assert (out / "files" / "sine.py").is_file()
    assert (out / "files" / "data/logo.png").is_file()

    manifest = json.loads((out / "manifest.json").read_text())
    assert manifest["fused_render_bundle"] == 2
    assert manifest["root"] == "files"
    assert manifest["page"] == "page.html"
    assert manifest["entrypoints"][0] == {"path": "./sine.py", "name": "sine", "key": "sine.py"}
    assert manifest["assets"][0] == {"path": "./data/logo.png", "name": "data/logo.png"}
    assert manifest["cache_max_age"] == "0s"  # default: off


def test_export_page_writes_cache_max_age(tmp_path):
    _write(tmp_path, "src/page.html", "<script>fused.runPython('./sine.py', {});</script>")
    _write(tmp_path, "src/sine.py", "def main():\n    return 1\n")
    out = tmp_path / "bundle"
    export_page(str(tmp_path / "src" / "page.html"), str(out), cache_max_age="5m")
    manifest = json.loads((out / "manifest.json").read_text())
    assert manifest["cache_max_age"] == "5m"


def test_export_page_rejects_invalid_cache_max_age(tmp_path):
    _write(tmp_path, "page.html", "<html></html>")
    with pytest.raises(ExportError, match="cache_max_age"):
        export_page(str(tmp_path / "page.html"), str(tmp_path / "out"), cache_max_age="bogus")
    assert not (tmp_path / "out").exists()


def test_export_page_raises_on_error(tmp_path):
    _write(tmp_path, "page.html", "<script>fused.runPython('./missing.py', {});</script>")
    with pytest.raises(ExportError) as ei:
        export_page(str(tmp_path / "page.html"), str(tmp_path / "out"))
    assert "not found" in str(ei.value)
    assert not (tmp_path / "out").exists()


def test_non_html_input_rejected(tmp_path):
    p = _write(tmp_path, "notes.txt", "hi")
    with pytest.raises(ExportError):
        export_page(str(p), str(tmp_path / "out"))


@given(
    extra=st.dictionaries(
        st.sampled_from(["page/files/f", "page/assets/g", "files/k", "page.html", "out/manifest.json", "out/files/o"]),
        st.sampled_from(["author", '{"fused_render_bundle": 2}']),
    ),
    out=st.sampled_from(["page", ".", "out", "new"]),
)
def test_export_keeps_every_existing_file_and_refuses_a_nonempty_out_dir(extra, out):
    files = {"page/page.html": "<script>fused.runPython('./a.py', {});</script>", "page/a.py": "", **extra}
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(tmp)
        for rel, text in files.items():
            _write(root, rel, text)
        nonempty = (root / out).is_dir() and any((root / out).iterdir())
        with pytest.raises(ExportError, match="must be empty") if nonempty else contextlib.nullcontext():
            export_page(str(root / "page" / "page.html"), str(root / out))
        assert {rel: (root / rel).read_text() for rel in files if (root / rel).is_file()} == files


def test_failed_export_leaves_out_clean_so_retry_works(tmp_path, monkeypatch):
    # The bundle is built in a temp dir and swapped in with one atomic rename, so a failure
    # mid-build never leaves a partial out dir — out_dir stays absent/empty and a retry to the
    # same path is not blocked by the empty-dir check.
    _write(tmp_path, "src/page.html", "<script>fused.runPython('./a.py', {});</script>")
    _write(tmp_path, "src/a.py", "def main():\n    return 1\n")
    out = tmp_path / "bundle"

    real_copyfile = shutil.copyfile

    def boom(src, dst):  # fail the very first file copy (simulates a disk-full / crash)
        raise OSError("simulated mid-export failure")

    monkeypatch.setattr("fused_render.export.shutil.copyfile", boom)
    with pytest.raises(OSError, match="simulated mid-export failure"):
        export_page(str(tmp_path / "src" / "page.html"), str(out))
    # out_dir was never populated — absent, or empty if the caller pre-created it.
    assert not out.exists() or not any(out.iterdir())

    monkeypatch.setattr("fused_render.export.shutil.copyfile", real_copyfile)
    plan = export_page(str(tmp_path / "src" / "page.html"), str(out))  # retry succeeds
    assert not plan.errors
    assert (out / "files" / "a.py").is_file()


def test_discovers_imported_sibling_module(tmp_path):
    # A first-party module a bundled entrypoint imports is auto-bundled as a resource, so
    # `import helpers` resolves on the hosted page without the author hand-listing it.
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "import helpers\n\ndef main():\n    return helpers.go()\n")
    _write(tmp_path, "helpers.py", "def go():\n    return 1\n")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert [(r.key, r.file) for r in plan.resources] == [("helpers.py", "files/helpers.py")]


def test_transitive_module_discovery(tmp_path):
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "from a import x\n\ndef main():\n    return x\n")
    _write(tmp_path, "a.py", "import b\nx = b.y\n")
    _write(tmp_path, "b.py", "y = 2\n")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert {r.key for r in plan.resources} == {"a.py", "b.py"}


def test_stdlib_and_thirdparty_imports_not_bundled(tmp_path):
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "import os\nimport pandas\n\ndef main():\n    return os.getpid()\n")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert plan.resources == []  # no os.py / pandas.py beside the page — nothing to bundle


def test_relative_import_not_bundled(tmp_path):
    # A hosted entrypoint runs flattened with no package context, so a relative import
    # cannot resolve and is not bundled (only absolute sibling imports are).
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "from . import helpers\n\ndef main():\n    return 1\n")
    _write(tmp_path, "helpers.py", "def go():\n    return 1\n")
    plan = plan_export(html, str(tmp_path))
    assert plan.resources == []


def test_module_already_an_asset_not_duplicated(tmp_path):
    # A file both imported AND fetched (rawUrl) ships once, as an asset — assets already
    # land at the real key, so the import resolves without a second resource copy.
    html = "<script>fused.runPython('./sine.py', {}); fused.rawUrl('./helpers.py');</script>"
    _write(tmp_path, "sine.py", "import helpers\n\ndef main():\n    return 1\n")
    _write(tmp_path, "helpers.py", "def go():\n    return 1\n")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert [a.name for a in plan.assets] == ["helpers.py"]
    assert plan.resources == []


def test_exclude_module_warns(tmp_path):
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "import helpers\n\ndef main():\n    return 1\n")
    _write(tmp_path, "helpers.py", "def go():\n    return 1\n")
    plan = plan_export(html, str(tmp_path), exclude=["helpers.py"])
    assert plan.resources == []
    assert any("helpers.py" in w and "import" in w for w in plan.warnings)


def test_syntax_error_in_entrypoint_yields_no_resources(tmp_path):
    # A page .py that does not parse yields no discovered imports (its own error surfaces
    # at run time, not during the export scan).
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "sine.py", "def main(:\n    return 1\n")
    _write(tmp_path, "helpers.py", "x = 1\n")
    plan = plan_export(html, str(tmp_path))
    assert plan.resources == []


def test_export_page_writes_resources(tmp_path):
    html = "<script>fused.runPython('./sine.py', {});</script>"
    _write(tmp_path, "src/page.html", html)
    _write(tmp_path, "src/sine.py", "import helpers\n\ndef main():\n    return helpers.go()\n")
    _write(tmp_path, "src/helpers.py", "def go():\n    return 1\n")
    out = tmp_path / "bundle"
    plan = export_page(str(tmp_path / "src" / "page.html"), str(out))
    assert not plan.errors
    assert (out / "files" / "helpers.py").is_file()
    manifest = json.loads((out / "manifest.json").read_text())
    assert manifest["resources"] == [{"key": "helpers.py"}]


def test_symlink_escaping_page_dir_rejected(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.py").write_text("def main():\n    return 'leak'\n")
    page = tmp_path / "page"
    page.mkdir()
    # A symlink beside the page that lexically stays local but points outside the tree.
    try:
        os.symlink(outside / "secret.py", page / "linked.py")
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not supported on this platform")
    html = "<script>fused.runPython('./linked.py', {});</script>"
    plan = plan_export(html, str(page))
    assert any("outside the page directory" in e for e in plan.errors)


_QUOTED = st.sampled_from("'\"").flatmap(
    lambda q: st.text("ab/. +,()'\"".replace(q, ""), max_size=5).map(lambda s: q + s + q)
)


@given(
    method=st.sampled_from(["runPython", "rawUrl", "readFile"]),
    first=_QUOTED,
    rest=st.lists(_QUOTED | _QUOTED.map("foo({})".format) | st.sampled_from(["name", "f(x)"]), max_size=3),
    tail=st.sampled_from([")", ", {})"]),
)
def test_only_a_whole_quoted_first_argument_is_a_literal_path(method, first, rest, tail):
    html = f"fused.{method}({' + '.join([first, *rest])}{tail}"
    assert _literal_paths(html, method) == ([] if rest else [first[1:-1]])
    assert _dynamic_call_count(html, method) == (1 if rest else 0)


# --- embedded bundle manifest (<script type="application/fused-bundle">) --------------


def _manifest_block(obj_json):
    return f'<script type="application/fused-bundle">{obj_json}</script>'


def test_manifest_glob_bundles_matching_files(tmp_path):
    # A glob in the embedded manifest bundles every match as a read-only asset, even
    # though no literal rawUrl names them — this is what lets a computed rawUrl resolve.
    html = _manifest_block('{"include": ["data/*.json"]}') + "<script>const u = fused.rawUrl('data/' + name);</script>"
    _write(tmp_path, "data/a.json", "1")
    _write(tmp_path, "data/b.json", "2")
    _write(tmp_path, "data/notes.txt", "skip")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert {a.name for a in plan.assets} == {"data/a.json", "data/b.json"}
    # The computed rawUrl call's warning is suppressed: the manifest bundles files to back
    # it (they show as "bundle" provenance assets), so the nag would be redundant.
    assert not any("computed path" in w for w in plan.warnings)


def test_manifest_recursive_glob(tmp_path):
    html = _manifest_block('{"include": ["tiles/**/*.png"]}')
    _write(tmp_path, "tiles/0/0.png", "P")
    _write(tmp_path, "tiles/1/2/3.png", "P")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert {a.name for a in plan.assets} == {"tiles/0/0.png", "tiles/1/2/3.png"}


def test_manifest_glob_does_not_traverse_the_pages_own_venv(tmp_path):
    # A page's folder now holds an in-tree .venv once it has been installed (D630).
    # A broad `**/*.py` include must not sweep tens of thousands of site-packages
    # files into the export, and even a narrow glob still pays a full venv
    # traversal per pattern if it isn't pruned from the walk.
    html = _manifest_block('{"include": ["**/*.py"]}')
    _write(tmp_path, "reader.py", "x = 1")
    _write(tmp_path, ".venv/lib/python3.12/site-packages/numpy.py", "leak")
    _write(tmp_path, ".venv/bin/python", "#!/bin/sh")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert {a.name for a in plan.assets} == {"reader.py"}


def test_manifest_literal_include_missing_is_error(tmp_path):
    # A literal (non-glob) manifest entry that isn't on disk is a blocking error,
    # exactly like an explicit /api/export include.
    html = _manifest_block('{"include": ["data/only.json"]}')
    plan = plan_export(html, str(tmp_path))
    assert any("not found" in e for e in plan.errors)


def test_manifest_zero_match_glob_warns_not_errors(tmp_path):
    html = _manifest_block('{"include": ["data/*.json"]}')
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert any("matched no files" in w for w in plan.warnings)


def test_manifest_bracket_filename_is_literal_not_glob(tmp_path):
    # A real filename with brackets (e.g. a browser "file[1].json" download) has no */?,
    # so it's treated as a literal include and bundled — not globbed as a character class
    # (which would match nothing and silently drop the file).
    html = _manifest_block('{"include": ["data/file[1].json"]}')
    _write(tmp_path, "data/file[1].json", "1")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert [a.name for a in plan.assets] == ["data/file[1].json"]


def test_manifest_missing_bracket_literal_is_error_not_warning(tmp_path):
    # And when that literal is absent, it's the blocking missing-literal error (a literal),
    # not a zero-match glob warning.
    html = _manifest_block('{"include": ["data/file[1].json"]}')
    plan = plan_export(html, str(tmp_path))
    assert any("not found" in e for e in plan.errors)
    assert not any("matched no files" in w for w in plan.warnings)


@given(
    st.lists(
        st.tuples(
            st.booleans(),
            st.lists(st.sampled_from(["data", "in", "out", "page", "outside", "..", "*", "**"]), max_size=2),
            st.sampled_from(["*", "**", "*.json"]),
        ),
        max_size=3,
    )
)
def test_manifest_globs_expand_only_inside_the_page_tree(raw):
    with tempfile.TemporaryDirectory() as tmp:
        root = Path(os.path.realpath(tmp))
        page = root / "page"
        for rel in ("page/data/a.json", "page/data/sub/b.json", "page/c.json", "sib.json", "outside/x.json"):
            _write(root, rel, "1")
        entries = [f"{root}/" * absolute + "/".join([*segs, last]) for absolute, segs, last in raw]
        unsafe = [e for e in entries if os.path.isabs(e) or posixpath.normpath(e).startswith("..")]
        safe = plan_export(_manifest_block(json.dumps({"include": [e for e in entries if e not in unsafe]})), str(page))
        with contextlib.suppress(OSError, NotImplementedError):
            os.symlink(root / "outside", page / "data" / "out")
            os.symlink(page / "data" / "sub", page / "data" / "in")
        plan = plan_export(_manifest_block(json.dumps({"include": entries})), str(page))
    expected = []
    for entry in unsafe:
        _reject_unsafe_rel(entry, "manifest include glob", expected)
    assert plan.errors == expected
    assert plan.assets == safe.assets


def test_manifest_block_stripped_before_scan(tmp_path):
    # A value inside the manifest that LOOKS like an unsupported call must not trip the
    # dependency scan — the block is removed before scanning.
    html = _manifest_block('{"include": ["writeFile-samples/*.json"], "note": "fused.writeFile( decoy"}')
    _write(tmp_path, "writeFile-samples/x.json", "1")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors  # the decoy text inside the manifest did not become an error
    assert {a.name for a in plan.assets} == {"writeFile-samples/x.json"}


def test_manifest_exclude_key_is_ignored_with_warning(tmp_path):
    html = _manifest_block('{"include": ["data/*.json"], "exclude": ["data/secret.json"]}')
    _write(tmp_path, "data/a.json", "1")
    _write(tmp_path, "data/secret.json", "2")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    # exclude is NOT applied (both files bundled) and the user is warned it was ignored.
    assert {a.name for a in plan.assets} == {"data/a.json", "data/secret.json"}
    assert any("'exclude' is ignored" in w for w in plan.warnings)


def test_manifest_unknown_key_ignored_forward_compat(tmp_path):
    # Forward-lenient: an unknown future directive does not break an older exporter.
    html = _manifest_block('{"include": ["data/a.json"], "futureThing": {"x": 1}}')
    _write(tmp_path, "data/a.json", "1")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert {a.name for a in plan.assets} == {"data/a.json"}


def test_manifest_malformed_json_is_error(tmp_path):
    html = _manifest_block('{"include": [')
    plan = plan_export(html, str(tmp_path))
    assert any("not valid JSON" in e for e in plan.errors)


def test_manifest_multiple_blocks_is_error(tmp_path):
    html = _manifest_block('{"include": []}') + _manifest_block('{"include": []}')
    plan = plan_export(html, str(tmp_path))
    assert any("at most one" in e for e in plan.errors)


def test_manifest_glob_symlink_escape_rejected(tmp_path):
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret.json").write_text("leak")
    page = tmp_path / "page"
    (page / "data").mkdir(parents=True)
    try:
        os.symlink(outside / "secret.json", page / "data" / "linked.json")
    except (OSError, NotImplementedError):
        pytest.skip("symlinks not supported on this platform")
    html = _manifest_block('{"include": ["data/*.json"]}')
    plan = plan_export(html, str(page))
    # The glob matched the symlink, but the safety gauntlet rejects the escape.
    assert any("outside the page directory" in e for e in plan.errors)


def test_manifest_include_deduped_with_literal_asset(tmp_path):
    # A file the manifest globs AND the page references literally is bundled once.
    html = _manifest_block('{"include": ["data/a.json"]}') + "<script>fused.rawUrl('data/a.json');</script>"
    _write(tmp_path, "data/a.json", "1")
    plan = plan_export(html, str(tmp_path))
    assert not plan.errors
    assert [a.name for a in plan.assets] == ["data/a.json"]


def test_manifest_include_bundled_through_export_page(tmp_path):
    html = _manifest_block('{"include": ["data/*.json"]}') + "<script>const u = fused.rawUrl('data/' + n);</script>"
    _write(tmp_path, "src/page.html", html)
    _write(tmp_path, "src/data/a.json", "1")
    _write(tmp_path, "src/data/b.json", "2")
    out = tmp_path / "bundle"
    plan = export_page(str(tmp_path / "src" / "page.html"), str(out))
    assert not plan.errors
    assert (out / "files" / "data/a.json").is_file()  # v2 payload dir
    assert (out / "files" / "data/b.json").is_file()
    manifest = json.loads((out / "manifest.json").read_text())
    assert {a["name"] for a in manifest["assets"]} == {"data/a.json", "data/b.json"}
