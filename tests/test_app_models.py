"""App-declared AI models (`[tool.fused-render.app.models]`): the parser, the
per-app accepted/substitution state, and the runtime resolver. The overview
endpoints and the AI-route substitution are covered further down."""
import json
import os

import pytest

from fused_render import app_models, background_apps


def _app(tmp_path, toml_body, name="app"):
    d = tmp_path / name
    d.mkdir()
    (d / "pyproject.toml").write_text(toml_body)
    (d / "index.html").write_text("<html></html>")
    return str(d)


ALL_VERBS = """
[tool.fused-render.app.models]
text = { model = "Qwen/Qwen3-4B-Instruct-GGUF", use = "Captions" }
image = { model = "black-forest-labs/FLUX.2-klein-4B" }
video = { model = "v/video" }
speech = { model = "s/speech" }
transcribe = { model = "t/whisper" }
embed = { model = "e/embed" }
decide = { model = "d/decide" }
vision = { model = "v/vision" }
"""


def test_declaration_normalizes_all_verbs(tmp_path):
    d = _app(tmp_path, ALL_VERBS)
    decl = app_models.load_declaration(d)
    assert set(decl) == {
        "text-generation", "text-to-image", "text-to-video", "text-to-speech",
        "automatic-speech-recognition", "embeddings", "text-classification",
        "image-to-text",
    }
    img = decl["text-to-image"]
    assert img == {"verb": "image", "model": "black-forest-labs/FLUX.2-klein-4B",
                   "use": None}
    txt = decl["text-generation"]
    assert txt["use"] == "Captions" and "swappable" not in txt


def test_unknown_key_and_bad_entries_ignored(tmp_path):
    d = _app(tmp_path, """
[tool.fused-render.app.models]
bogus = { model = "x/y" }
image = "not-a-table"
text = { model = "" }
speech = { model = "s/speech" }
""")
    assert list(app_models.load_declaration(d)) == ["text-to-speech"]


def test_invalid_toml_and_missing_file(tmp_path):
    d = _app(tmp_path, "this is [not toml")
    assert app_models.load_declaration(d) == {}
    assert app_models.load_declaration(str(tmp_path / "nope")) == {}


def test_models_only_pyproject_is_not_a_background_app(tmp_path):
    d = _app(tmp_path, ALL_VERBS)
    assert background_apps.load_manifest(d) is None


def test_hash_rules(tmp_path):
    a = app_models.declaration_hash(app_models.load_declaration(_app(tmp_path, ALL_VERBS, "a")))
    # `use` is a label only
    relabeled = ALL_VERBS.replace('use = "Captions"', 'use = "Other"')
    b = app_models.declaration_hash(app_models.load_declaration(_app(tmp_path, relabeled, "b")))
    assert a == b
    # a leftover `swappable` key is an unknown key: ignored, never hashed
    for i, val in enumerate(("true", "false")):
        left = ALL_VERBS.replace(
            'model = "black-forest-labs/FLUX.2-klein-4B"',
            f'model = "black-forest-labs/FLUX.2-klein-4B", swappable = {val}')
        assert left != ALL_VERBS
        decl = app_models.load_declaration(_app(tmp_path, left, f"c{i}"))
        assert "swappable" not in decl["text-to-image"]
        assert app_models.declaration_hash(decl) == a
    changed = ALL_VERBS.replace("v/video", "v/video2")
    d_ = app_models.declaration_hash(app_models.load_declaration(_app(tmp_path, changed, "d")))
    assert d_ != a
    more = ALL_VERBS + '\n'
    extra = _app(tmp_path, more.replace('video = { model = "v/video" }\n', ""), "e")
    assert app_models.declaration_hash(app_models.load_declaration(extra)) != a


def test_state_roundtrip(tmp_path):
    d = _app(tmp_path, ALL_VERBS)
    assert app_models.read_state(d) == {}
    app_models.write_state(d, True, "h", {"text-to-image": "x/y"})
    assert app_models.read_state(d) == {
        "accepted": True, "hash": "h", "substitutions": {"text-to-image": "x/y"}}
    with open(os.path.join(d, ".fused", "models.json"), "w") as f:
        f.write("{corrupt")
    assert app_models.read_state(d) == {}


def test_find_app_dir_from_nested_page(tmp_path):
    d = _app(tmp_path, ALL_VERBS)
    sub = os.path.join(d, "pages")
    os.makedirs(sub)
    page = os.path.join(sub, "x.html")
    open(page, "w").write("<html/>")
    assert app_models.find_app_dir(page) == d
    assert app_models.find_app_dir(d) == d
    other = tmp_path / "plain"
    other.mkdir()
    assert app_models.find_app_dir(str(other / "a.html")) is None


def _accepted(tmp_path, subs, toml=ALL_VERBS):
    d = _app(tmp_path, toml)
    decl = app_models.load_declaration(d)
    app_models.write_state(d, True, app_models.declaration_hash(decl), subs)
    return d


IMG = "black-forest-labs/FLUX.2-klein-4B"


def test_resolve_auto_pick_then_default_then_none(tmp_path):
    d = _accepted(tmp_path, {"text-to-image": "other/img"})
    page = os.path.join(d, "index.html")
    assert app_models.resolve_auto(page, "text-to-image") == "other/img"
    # no pick for video: the author's declared default
    assert app_models.resolve_auto(page, "text-to-video") == "v/video"
    # a page deeper in the app resolves to the same app
    os.makedirs(os.path.join(d, "sub"))
    assert app_models.resolve_auto(os.path.join(d, "sub", "x.html"),
                                   "text-to-image") == "other/img"


def test_resolve_auto_pick_applies_unaccepted_and_stale(tmp_path):
    d = _app(tmp_path, ALL_VERBS)
    page = os.path.join(d, "index.html")
    app_models.write_state(d, False, "x", {"text-to-image": "other/img"})
    assert app_models.resolve_auto(page, "text-to-image") == "other/img"
    app_models.write_state(d, True, "stale-hash", {"text-to-image": "other/img"})
    assert app_models.resolve_auto(page, "text-to-image") == "other/img"


def test_resolve_auto_nothing_to_resolve(tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    page = os.path.join(d, "index.html")
    assert app_models.resolve_auto(None, "text-to-image") is None
    assert app_models.resolve_auto("/nonexistent/p.html", "text-to-image") is None
    assert app_models.resolve_auto(page, "text-to-speech") is None  # undeclared cap
    plain = tmp_path / "plain"
    plain.mkdir()
    assert app_models.resolve_auto(str(plain / "a.html"), "text-to-image") is None


# ------------------------------------------------------------- endpoints

from fastapi.testclient import TestClient  # noqa: E402

from fused_render.ai import hub_cache  # noqa: E402
from fused_render.server import create_app  # noqa: E402
from fused_render.server.routers import ai_runtime  # noqa: E402


def _catalog(downloaded=()):
    def entry(i, label, size, **kw):
        return {"id": i, "label": label, "size_gb": size, "source": "curated",
                "downloaded": i in downloaded, "repo": i, **kw}
    return [
        {"capability": "text-to-image", "models": [
            entry("black-forest-labs/FLUX.2-klein-4B", "FLUX.2 klein 4B", 7.8),
            entry("other/small-img", "Small image", 3.4),
            entry("other/not-here", "Not here", 5.0)]},
        {"capability": "text-generation", "models": [
            entry("Qwen/Qwen3-4B-Instruct-GGUF", "Qwen3 4B", 2.5)]},
    ]


@pytest.fixture()
def api(tmp_path, monkeypatch):
    fdir = tmp_path / "Fused"
    fdir.mkdir()
    monkeypatch.setenv("FUSED_RENDER_DIR", str(fdir))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    state = {"downloaded": set()}
    monkeypatch.setattr(ai_runtime, "_catalog_with_downloads",
                        lambda: _catalog(state["downloaded"]))
    monkeypatch.setattr(hub_cache, "is_downloaded",
                        lambda mid, cached=None: mid in state["downloaded"])
    client = TestClient(create_app(start_dir=str(tmp_path)))
    client.state = state
    client.root = tmp_path
    return client


def _overview(api, d):
    r = api.get("/api/app-models/overview", params={"path": os.path.join(d, "index.html")})
    assert r.status_code == 200, r.text
    return r.json()


def test_overview_undeclared_folder(api, tmp_path):
    d = tmp_path / "plain"
    d.mkdir()
    assert _overview(api, str(d))["declares"] is False


def test_overview_local_not_downloaded(api, tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    ov = _overview(api, d)
    assert ov["declares"] and not ov["accepted"]
    by = {r["capability"]: r for r in ov["rows"]}
    img = by["text-to-image"]
    assert img["provider"] == "local" and img["downloaded"] is False
    assert img["sizeGb"] == 7.8 and img["label"] == "FLUX.2 klein 4B"
    assert img["use"] == "Image generation"
    assert by["text-generation"]["use"] == "Captions"
    assert ov["totalGb"] == pytest.approx(10.3)
    assert ov["needGb"] == pytest.approx(10.3)
    assert ov["etaMin"] == 9  # ceil(10.3 * 1024 / 20 / 60)


def test_overview_apple_and_cloud_need_nothing(api, tmp_path):
    d = _app(tmp_path, """
[tool.fused-render.app.models]
text = { model = "afm-text" }
decide = { model = "sonnet" }
""")
    ov = _overview(api, d)
    assert {r["provider"] for r in ov["rows"]} == {"apple", "cloud"}
    assert all(r["downloaded"] and r["sizeGb"] is None for r in ov["rows"])
    assert ov["needGb"] == 0 and ov["etaMin"] is None


def test_candidates_only_downloaded_same_capability(api, tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    api.state["downloaded"] = {"other/small-img", "Qwen/Qwen3-4B-Instruct-GGUF"}
    by = {r["capability"]: r for r in _overview(api, d)["rows"]}
    assert by["text-to-image"]["candidates"] == [
        {"id": "other/small-img", "label": "Small image", "sizeGb": 3.4}]
    # the only text model in the catalog is the declared one, so there is
    # nothing else downloaded to offer (every row is swappable now)
    assert by["text-generation"]["candidates"] == []
    assert "swappable" not in by["text-to-image"]
    assert by["text-generation"]["downloaded"] is True


def _accept(api, d, subs=None):
    return api.post("/api/app-models/accept", json={
        "path": os.path.join(d, "index.html"), "substitutions": subs or {}})


def test_accept_roundtrip_and_declaration_change(api, tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    api.state["downloaded"] = {"other/small-img"}
    r = _accept(api, d, {"text-to-image": "other/small-img"})
    assert r.status_code == 200 and r.json()["ok"] is True
    ov = _overview(api, d)
    assert ov["accepted"] is True
    assert {r_["capability"]: r_["choice"] for r_ in ov["rows"]}["text-to-image"] == "other/small-img"
    assert app_models.read_state(d)["substitutions"] == {"text-to-image": "other/small-img"}
    # declared id as the substitute is not stored
    _accept(api, d, {"text-to-image": "black-forest-labs/FLUX.2-klein-4B"})
    assert app_models.read_state(d)["substitutions"] == {}
    # a changed declaration asks again
    with open(os.path.join(d, "pyproject.toml"), "a") as f:
        f.write('video = { model = "v/video" }\n')
    assert _overview(api, d)["accepted"] is False


def test_accept_substitution_needs_no_swappable_key(api, tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    assert "swappable" not in open(os.path.join(d, "pyproject.toml")).read()
    api.state["downloaded"] = {"other/small-img"}
    r = _accept(api, d, {"text-to-image": "other/small-img"})
    assert r.status_code == 200 and r.json()["ok"] is True
    with open(os.path.join(d, ".fused", "models.json")) as f:
        assert json.load(f)["substitutions"] == {"text-to-image": "other/small-img"}


def test_accept_still_rejects_undownloaded_substitute(api, tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    r = _accept(api, d, {"text-to-image": "other/small-img"})  # in catalog, not downloaded
    assert r.status_code == 400 and "not a downloaded" in r.text
    assert not os.path.exists(os.path.join(d, ".fused", "models.json"))


def test_accept_rejects_bad_substitutes(api, tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    assert _accept(api, d, {"text-to-image": "other/not-here"}).status_code == 400
    api.state["downloaded"] = {"other/small-img", "Qwen/other-text"}
    assert _accept(api, d, {"text-generation": "Qwen/other-text"}).status_code == 400
    assert _accept(api, d, {"text-to-video": "x/y"}).status_code == 400
    assert not app_models.read_state(d)


def test_accept_undeclared_is_404(api, tmp_path):
    d = tmp_path / "plain"
    d.mkdir()
    assert _accept(api, str(d)).status_code == 404


ALL_VERBS_SMALL = """
[tool.fused-render.app.models]
image = { model = "black-forest-labs/FLUX.2-klein-4B" }
text = { model = "Qwen/Qwen3-4B-Instruct-GGUF", use = "Captions" }
"""


# ------------------------------------------------- runtime substitution

import asyncio  # noqa: E402
from urllib.parse import quote  # noqa: E402

from fastapi.responses import JSONResponse  # noqa: E402

from fused_render.server import ai as server_ai  # noqa: E402

DECLARED = {
    "text-to-image": ("image", "decl/image", "/api/ai/image"),
    "text-to-video": ("video", "decl/video", "/api/ai/video"),
    "text-to-speech": ("speech", "decl/speech", "/api/ai/speech"),
    "automatic-speech-recognition": ("transcribe", "decl/asr", "/api/ai/transcribe"),
    "embeddings": ("embed", "decl/embed", "/api/ai/embed"),
    "text-classification": ("decide", "decl/decide", "/api/ai/decide"),
    "image-to-text": ("vision", "decl/vision", "/api/ai/vision"),
}


@pytest.fixture()
def swapped_app(tmp_path):
    lines = "\n".join(
        f'{verb} = {{ model = "{model}" }}'
        for verb, model, _ in DECLARED.values())
    lines += '\ntext = { model = "decl/text" }'
    d = _app(tmp_path, "[tool.fused-render.app.models]\n" + lines)
    decl = app_models.load_declaration(d)
    subs = {cap: f"sub/{decl[cap]['verb']}" for cap in decl}
    app_models.write_state(d, True, app_models.declaration_hash(decl), subs)
    return os.path.join(d, "index.html")


@pytest.fixture()
def rt(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_DIR", str(tmp_path / "Fused"))
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    (tmp_path / "Fused").mkdir()
    seen = []

    def record(body, *a, **k):
        seen.append(body.get("model"))
        return JSONResponse({"error": "stop"}, status_code=400)

    monkeypatch.setattr(ai_runtime, "_reject_unknown", record)
    client = TestClient(create_app(start_dir=str(tmp_path)))
    client.seen = seen
    return client


def _post(rt, url, body, page):
    return rt.post(url, json=body, headers={
        "X-Fused": "1", "X-Fused-Page": quote(page, safe="")})


@pytest.mark.parametrize("cap", list(DECLARED))
def test_media_routes_only_auto_is_rewritten(rt, swapped_app, cap):
    verb, declared, url = DECLARED[cap]
    _post(rt, url, {"model": "auto"}, swapped_app)
    _post(rt, url, {"model": declared}, swapped_app)  # explicit id: never swapped
    _post(rt, url, {}, swapped_app)                   # omitted: never filled
    _post(rt, url, {"model": "undeclared/x"}, swapped_app)
    assert rt.seen == [f"sub/{verb}", declared, None, "undeclared/x"]


def test_auto_falls_back_to_declared_default_without_pick(rt, tmp_path):
    d = _app(tmp_path, ALL_VERBS_SMALL)
    _post(rt, "/api/ai/image", {"model": "auto"}, os.path.join(d, "index.html"))
    assert rt.seen == [IMG]


def test_auto_key_removed_without_page_or_declaration(rt, swapped_app, tmp_path):
    plain = tmp_path / "plain"
    plain.mkdir()
    _post(rt, "/api/ai/image", {"model": "auto"}, str(plain / "a.html"))
    rt.post("/api/ai/image", json={"model": "auto"}, headers={"X-Fused": "1"})
    assert rt.seen == [None, None]


def test_auto_with_provider_keeps_existing_mismatch_handling():
    body = {"model": "auto", "provider": "claude"}
    ai_runtime._apply_app_model(body, None, "text-generation")
    assert body == {"provider": "claude"}  # key dropped, provider untouched


def test_explicit_provider_no_model_untouched_with_pick(swapped_app):
    # the old bug: {provider:"claude"} with no model became a local id
    body = {"provider": "claude", "prompt": "hi"}
    ai_runtime._apply_app_model(body, quote(swapped_app, safe=""), "text-generation")
    assert body == {"provider": "claude", "prompt": "hi"}


def test_download_route_auto_resolves_to_pick(rt, swapped_app, monkeypatch):
    seen = []

    def record(body, model):
        seen.append(model)
        return None, JSONResponse({"error": "stop"}, status_code=400)

    monkeypatch.setattr(ai_runtime, "_resolve_capability", record)
    _post(rt, "/api/ai/runtime/download",
          {"model": "auto", "capability": "text-to-image"}, swapped_app)
    _post(rt, "/api/ai/runtime/download",
          {"model": "decl/image", "capability": "text-to-image"}, swapped_app)
    assert seen == ["sub/image", "decl/image"]


def _relay(swapped_app, monkeypatch, models, page=None):
    seen = []

    def fake_local(model, *a, **k):
        seen.append(model)
        return JSONResponse({"ok": True})

    monkeypatch.setattr(server_ai, "_local_relay", fake_local)
    monkeypatch.setattr(server_ai, "_images_unsupported_by_runner", lambda m: None)
    for model in models:
        body = {"prompt": "hi", **({"model": model} if model else {})}
        asyncio.run(server_ai._ai_relay(body, page=page or swapped_app))
    return seen


def test_text_relay_only_auto_is_rewritten(swapped_app, monkeypatch):
    seen = _relay(swapped_app, monkeypatch, ["auto", "decl/text", "other/untouched"])
    assert seen == ["sub/text", "decl/text", "other/untouched"]


def test_text_relay_auto_uses_declared_default_without_pick(tmp_path, monkeypatch):
    d = _app(tmp_path, '[tool.fused-render.app.models]\ntext = { model = "decl/text" }')
    page = os.path.join(d, "index.html")
    assert _relay(page, monkeypatch, ["auto"], page=page) == ["decl/text"]
