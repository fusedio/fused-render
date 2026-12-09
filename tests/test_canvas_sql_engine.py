"""The local SQL engine offered to a canvas node's framed page (SPEC §53.3
NW-7): the `sql_engine` field of
GET /api/canvases/status."""

import importlib.metadata

import fused_render.canvases as canvases_mod
import pytest
from fastapi.testclient import TestClient
from fused_render.server import create_app
from fused_render.sql import runner

FUSED = {"X-Fused": "1"}


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.setenv("FUSED_RENDER_CANVASES_DIR", str(tmp_path / "canvases"))
    monkeypatch.delenv("FUSED_RENDER_ENGINE", raising=False)
    monkeypatch.delenv("FUSED_RENDER_WORKBENCH_ENV", raising=False)
    monkeypatch.setenv("FUSED_RENDER_FUSED_CREDENTIALS", str(tmp_path / "creds.json"))
    canvases_mod._cli_cache_clear()
    yield TestClient(create_app(start_dir=str(tmp_path)))
    canvases_mod._cli_cache_clear()


def _status(client):
    res = client.get("/api/canvases/status")
    assert res.status_code == 200
    return res.json()


# ------------------------------------------------------------- preference


def test_the_removed_preferences_are_unknown_keys(client, tmp_path):
    for key in ("canvases_sql_engine", "canvases_node_seed"):
        res = client.put("/api/prefs", json={key: True}, headers=FUSED)
        assert res.status_code == 400
        assert key not in res.json()["error"]
    # A key a prefs file still holds is ignored.
    (tmp_path / "home").mkdir(exist_ok=True)
    (tmp_path / "home" / "prefs.json").write_text(
        '{"canvases_sql_engine": false, "canvases_node_seed": false}', encoding="utf-8"
    )
    assert client.get("/api/prefs").status_code == 200


# ----------------------------------------------------------------- status


def test_status_offers_the_engine_with_the_preference_on(client, monkeypatch):
    pytest.importorskip("duckdb")
    monkeypatch.setattr(runner, "available", lambda: True)
    assert _status(client)["sql_engine"] == {
        "name": "duckdb",
        "version": importlib.metadata.version("duckdb"),
    }


def test_status_offers_nothing_when_the_engine_is_not_installed(client, monkeypatch):
    monkeypatch.setattr(runner, "available", lambda: False)
    assert _status(client)["sql_engine"] is None


def test_status_never_imports_or_starts_the_engine(client, monkeypatch):
    monkeypatch.setattr(runner, "available", lambda: True)
    monkeypatch.setattr(importlib.metadata, "version", lambda name: "9.9.9")

    def boom(*a, **k):
        raise AssertionError("the status read started the engine")

    for name in ("open_session", "start"):
        if hasattr(runner, name):
            monkeypatch.setattr(runner, name, boom)
    assert _status(client)["sql_engine"] == {"name": "duckdb", "version": "9.9.9"}
