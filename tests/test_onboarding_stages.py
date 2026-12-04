"""The onboarding tracks end on the Home step (2026-12-02): the old last
stages, `app` (a first app) and `canvas` (a first canvas), are counted by no
track and observed by nothing, but a record an older build stored, or an
older tab still posts, is kept and served as before (shell/onboarding.py
STEPS)."""
from __future__ import annotations

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from fused_render.shell import onboarding, prefs, storage

FUSED = {"X-Fused": "1"}


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME", str(tmp_path / "home"))
    monkeypatch.delenv(onboarding.FORCE_ENV, raising=False)
    return tmp_path


def _client():
    app = FastAPI()
    app.include_router(onboarding.router)
    return TestClient(app)


def test_no_track_counts_a_first_app_or_canvas():
    for track, stages in onboarding.TRACK_STAGES.items():
        assert "app" not in stages and "canvas" not in stages, track
    assert onboarding.TRACK_STAGES["local"] == ("agent", "about", "git", "chrome", "models", "fda")
    assert onboarding.TRACK_STAGES["workbench"] == ("agent", "about", "signin", "indexes", "fda")


def test_stored_legacy_records_are_still_served(home):
    with prefs._PREFS_LOCK:
        storage.write_json(prefs._path(), {"onboarding": {
            "version": onboarding.VERSION,
            "track": "workbench",
            "completed_at": 5.0,
            "stages": {
                "app": {"status": "complete", "meta": {"via": "composer"}, "updated_at": 1.0},
                "canvas": {"status": "pending", "meta": {}, "updated_at": 2.0},
            },
        }})
    stages = onboarding.snapshot()["stages"]
    assert stages["app"] == {"status": "complete", "meta": {"via": "composer"}, "updated_at": 1.0}
    # Not observed any more: a stored `pending` is what the wizard last wrote.
    assert stages["canvas"] == {"status": "pending", "meta": {}, "updated_at": 2.0}


def test_an_older_tab_may_still_post_the_old_stages(home):
    c = _client()
    for stage in ("app", "canvas"):
        r = c.post("/api/onboarding/stage", json={"stage": stage, "status": "complete"}, headers=FUSED)
        assert r.status_code == 200, r.text
        assert r.json()["stages"][stage]["status"] == "complete"


def test_nothing_observes_the_old_stages(home, monkeypatch):
    # A workspace with an app in it used to tick `app` on every read.
    fused = home / "Fused"
    (fused / "local" / "my-app").mkdir(parents=True)
    monkeypatch.setenv("FUSED_RENDER_DIR", str(fused))
    stages: dict = {}
    onboarding._observe(stages, "workbench")
    assert "app" not in stages and "canvas" not in stages
