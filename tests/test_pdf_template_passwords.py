"""templates/pdf/passwords.py: the PDF viewer's remembered-password store."""
import importlib.util
import os
import stat
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parent.parent / "fused_render" / "templates" / "pdf" / "passwords.py"


@pytest.fixture
def pw(tmp_path, monkeypatch):
    monkeypatch.setenv("FUSED_RENDER_HOME_DIR", str(tmp_path / "home"))
    spec = importlib.util.spec_from_file_location("_pdf_passwords_test", SCRIPT)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_round_trip(pw, tmp_path):
    pdf = str(tmp_path / "a.pdf")
    assert pw.main("get", pdf) == {"password": None}
    assert pw.main("put", pdf, "secret") == {"ok": True}
    assert pw.main("get", pdf) == {"password": "secret"}
    assert pw.main("forget", pdf) == {"ok": True}
    assert pw.main("get", pdf) == {"password": None}
    assert pw.main("forget", pdf) == {"ok": True}  # idempotent


@pytest.mark.skipif(os.name == "nt", reason="POSIX mode bits")
def test_owner_only(pw, tmp_path):
    pw.main("put", str(tmp_path / "a.pdf"), "secret")
    store = tmp_path / "home" / "pdf-passwords"
    assert stat.S_IMODE(store.stat().st_mode) == 0o700
    (record,) = store.iterdir()
    assert stat.S_IMODE(record.stat().st_mode) == 0o600
    assert "a.pdf" not in record.name  # keyed by hash, not by path


def test_same_file_via_symlink_shares_a_record(pw, tmp_path):
    real = tmp_path / "real.pdf"
    real.write_bytes(b"%PDF")
    link = tmp_path / "link.pdf"
    link.symlink_to(real)
    pw.main("put", str(real), "secret")
    assert pw.main("get", str(link)) == {"password": "secret"}


def test_rejects_bad_input(pw, tmp_path):
    assert "error" in pw.main("get", "")
    assert "error" in pw.main("put", str(tmp_path / "a.pdf"), "")
    assert "error" in pw.main("nope", str(tmp_path / "a.pdf"))
